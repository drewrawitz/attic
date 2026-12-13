import * as Core from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

// The Worker's nightly run, fired by hand, and what the Worker logged while it ran.

// Hands `body` a way to read what the Worker has logged since it was called. Alchemy's local
// runtime passes on each line the Worker logs, tagged with the Worker's name in the stack.
const whileReading = async <A>(body: (logged: () => string) => Promise<A>) => {
  const scope = Effect.runSync(Scope.make());
  const read = Effect.runSync(Scope.provide(Core.captureResourceLog("Worker"), scope));
  try {
    return await body(() => Effect.runSync(read));
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Fires the Worker's `scheduled` handler, the way a Cron Trigger does, through the address
// Alchemy's local runtime keeps for that. The answer comes once the handler has returned.
// `outcome` is "ok" unless the handler threw. `log` is the line the chore with this name logged
// for the run, with its newline: each chore logs one. The log reaches the tests a moment after
// the handler returns, so this waits for that line.
//
// The local runtime also fires the Worker's Cron Trigger on its own clock, at 03:00 UTC under
// the tests' settings. A test that is running at that very second sees a run it did not fire.
export const runNightly = (url: string, chore: string) =>
  whileReading(async (logged) => {
    const fired = await fetch(`${url}/cdn-cgi/handler/scheduled?format=json`, { method: "POST" });
    const { outcome } = (await fired.json()) as { outcome: string };

    const lineOf = (text: string) => {
      const line = text.split("\n").find((line) => line.startsWith(`${chore}: `));
      return line === undefined ? "" : `${line}\n`;
    };
    // A handler that threw logged nothing of its own, so there is no line to wait for.
    let log = "";
    for (let waited = 0; outcome === "ok" && waited < 2000 && log === ""; waited += 20) {
      await pause(20);
      log = lineOf(logged());
    }
    return { outcome, log };
  });
