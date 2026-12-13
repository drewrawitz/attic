import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import Stack, { BACKUP_SETTINGS } from "../../alchemy.run.ts";
import { startFakeCloudflare } from "./fake-cloudflare.ts";
import { startFakeGoogle } from "./fake-google.ts";

// What every test file that talks to the Worker starts from: the stack, and a stand-in for
// Google. A file that imports this deploys the stack before its first test. The files share one
// stage, one Worker, and one port, so they run one after another (see `fileParallelism` in
// vite.config.ts).
//
// Runs the whole stack on Alchemy's local simulators: the Worker in workerd, with local D1,
// R2, and KV behind its bindings. Nothing here touches a Cloudflare account, and nothing
// calls Google. The Worker's two calls to Google go to a stand-in on this machine, which
// knows the OAuth client the tests pretend the User created.
export const GOOGLE_CLIENT = { id: "test-google-client", secret: "test-google-secret" };
export const google = await startFakeGoogle(GOOGLE_CLIENT);

// The Worker's one call to Cloudflare's API, for an export of the database, goes to a stand-in
// too, which knows the token the tests pretend the User made for it. Every file has it,
// though only the tests of the backup hand the Worker that token (test/support/backup.ts): no
// Worker under test can reach Cloudflare itself, whatever it is given.
export const EXPORT_TOKEN = "test-export-token";
export const cloudflare = await startFakeCloudflare(EXPORT_TOKEN);

// The key the Worker signs links with in the tests, so that a test can sign one of its own.
export const SIGNING_KEY = "test-signing-key";

const harness = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
export const { test, beforeAll, afterAll, deploy } = harness;

// The tests bring their own settings, so they pass on a fresh clone and are not changed by
// whatever a local .env holds. The timezone is left unset, which is UTC, and so is the
// currency, which is USD. Every setting of the backup is left unset too, which is off, so a
// .env that holds a real backup bucket and a real token never reaches a test. The wait between
// two calls about an export is cut to nothing much, so no test sits through the real one.
const SETTINGS: Record<string, string | undefined> = {
  ATTIC_TIMEZONE: undefined,
  ATTIC_CURRENCY: undefined,
  GOOGLE_CLIENT_ID: GOOGLE_CLIENT.id,
  GOOGLE_CLIENT_SECRET: GOOGLE_CLIENT.secret,
  GOOGLE_TOKEN_URL: google.tokenUrl,
  GOOGLE_USERINFO_URL: google.userinfoUrl,
  ALLOWED_EMAILS: " Allowed@Example.com , second@example.com ",
  ...Object.fromEntries(BACKUP_SETTINGS.map((name) => [name, undefined])),
  CLOUDFLARE_API_URL: cloudflare.apiUrl,
  EXPORT_WAIT_MS: "10",
  SIGNING_KEY,
};

// Deploys the stack with those settings, or with some of them changed or left unset, the
// way the User would after editing .env. For these names the tests are the only source, so a
// setting left unset here stays unset whatever the environment or .env says. Everything else
// is still read from there. A second deploy replaces the Worker in place: it keeps its
// address, its KV, and its database.
export const deployWith = (changed: Record<string, string | undefined> = {}) =>
  Effect.flatMap(ConfigProvider.ConfigProvider, (environment) => {
    const settings = { ...SETTINGS, ...changed };
    const fromTests = ConfigProvider.fromEnv({
      env: Object.fromEntries(
        Object.entries(settings).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    });
    return deploy(Stack).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.make((path) =>
          (String(path[0]) in settings ? fromTests : environment).load(path),
        ),
      ),
    );
  });

// There is no `afterAll(destroy(Stack))`. In 2.0.0-beta.81 it never returns behind the
// harness's sidecar process, and the sidecar stays on because it is how `alchemy dev` runs.
// So this stack's local state stays in .alchemy/ between runs, and these tests have to keep
// passing against whatever an earlier run left there.
export const stack = beforeAll(
  Effect.gen(function* () {
    const outputs = yield* deployWith();
    // The OAuth metadata needs no token, so it answers as soon as workerd is serving.
    yield* Test.getWhenReady(`${outputs.url}/.well-known/oauth-authorization-server`);
    return outputs;
  }),
);

afterAll(Effect.promise(() => Promise.all([google.close(), cloudflare.close()])));

// A test body that talks to the Worker over HTTP, given its address.
export const onWorker = (body: (url: string) => Promise<void>) =>
  Effect.flatMap(stack, ({ url }) => Effect.promise(() => body(url!)));

// A second deploy returns a moment before the restarted Worker takes over, and until then
// the old one still answers. So what follows a change of settings is checked until it holds.
// The check has to be one the old Worker fails. If it passes on both, the next deploy can land
// while this one is still restarting the Worker, and that takes down Alchemy's sidecar in
// 2.0.0-beta.81: it dies on `write EPIPE`, and the test with "WebSocket connection failed".
export const eventually = (check: (url: string) => Promise<void>) =>
  Effect.flatMap(stack, ({ url }) =>
    Effect.retry(
      Effect.tryPromise(() => check(url!)),
      Schedule.max([Schedule.spaced("50 millis"), Schedule.recurs(100)]),
    ),
  );
