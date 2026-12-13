import { DAYS_A_FILE_IS_KEPT, filesPastKeeping, type ListedFile } from "@attic/core";
import { D1Client } from "@effect/sql-d1";
import { Effect } from "effect";
import type { WorkerEnv } from "../../../alchemy.run.ts";

// The nightly sweep and undo use the same cutoff so that a Document can always come back
// with its file during the undo window (ADR 0011).

// The most files one list of a bucket gives, and the most keys one delete takes. R2's reference
// for its Workers API gives 1,000 for each (read on 2026-11-05).
const MOST_LISTED = 1000;
const MOST_DELETED = 1000;

// How many there are of something, in words for the log: 1 file, 2 files.
const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

export const fileSweep = async (env: WorkerEnv): Promise<void> => {
  let step = "listing FILES";
  try {
    const database = D1Client.layer({ db: env.DB });

    // The bucket is listed a page at a time, and each page is judged as it comes. A list can
    // give fewer files than it was asked for and still not be the last, so only `truncated`
    // says whether there are more. Nothing is removed until the whole bucket has been listed.
    const removable: ListedFile[] = [];
    let waiting = 0;
    let cursor: string | undefined;
    do {
      const listed = await env.FILES.list({
        limit: MOST_LISTED,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const files = listed.objects.map(({ key, size, uploaded }) => ({ key, size, uploaded }));
      if (files.length > 0) {
        step = "checking which files have no Document";
        const judged = await Effect.runPromise(
          filesPastKeeping(files).pipe(Effect.provide(database)),
        );
        removable.push(...judged.removable);
        waiting += judged.waiting;
        step = "listing FILES";
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor !== undefined);

    for (let at = 0; at < removable.length; at += MOST_DELETED) {
      const part = removable.slice(at, at + MOST_DELETED);
      step = `deleting ${counted(part.length, "file")} from FILES after removing ${at}`;
      await env.FILES.delete(part.map(({ key }) => key));
    }
    const bytes = removable.reduce((sum, { size }) => sum + size, 0);
    console.log(
      `file sweep: removed ${counted(removable.length, "file")}, ${bytes} bytes. ${waiting} more ${waiting === 1 ? "is" : "are"} waiting out their ${DAYS_A_FILE_IS_KEPT} days.`,
    );
  } catch (error) {
    // Keep the error name and R2's numeric code, but not a message that may contain file keys.
    const name = error instanceof Error ? error.name : typeof error;
    const code =
      error instanceof Error && "code" in error && typeof error.code === "number"
        ? ` (${error.code})`
        : "";
    console.error(`file sweep: failed while ${step}: ${name}${code}.`);
  }
};
