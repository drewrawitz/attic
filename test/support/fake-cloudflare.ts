import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { serve } from "./stand-in.ts";

// What the stand-in does with the exports it is asked for, until it is told otherwise.
export interface ExportBehavior {
  // The SQL an export holds.
  readonly sql: string;
  // How many times it says an export is not done yet, before it is.
  readonly notYet?: number;
  // The export fails, and this is the reason Cloudflare gives.
  readonly error?: string;
  // The token is turned away, as one without the permission is.
  readonly refusesToken?: boolean;
}

// A file in the stand-in's bucket.
export interface StoredFile {
  readonly key: string;
  readonly body: Uint8Array;
  // The type it was stored with. A file stored with none has no `http_metadata`.
  readonly type?: string;
  // Its ETag, when it is not the MD5 of its body, as for a file uploaded in parts.
  readonly etag?: string;
}

// What the stand-in's bucket holds and does, until it is told otherwise.
export interface BucketBehavior {
  readonly files: ReadonlyArray<StoredFile>;
  // How many files a page of the list holds at the most. Cloudflare's own cap is 1000.
  readonly pageSize?: number;
  // The key of a file that comes down with a byte changed.
  readonly damaged?: string;
}

const MALFORMED = {
  success: false,
  errors: [{ code: 7400, message: "The request is malformed" }],
  messages: [],
  result: null,
};

const bodyOf = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return JSON.parse(text) as Record<string, unknown>;
};

// Stands in for Cloudflare's API for a backup by hand (ADR 0018). The D1 export takes a
// bookmark to poll and gives back a signed address. R2 lists the bucket a page at a time,
// leaving out `result_info` on the last page, and serves each file by its key.
export const startFakeCloudflare = async (token: string) => {
  let behavior: ExportBehavior = { sql: "" };
  // The export that is running: its bookmark, and how many more times it is not done.
  let running: { bookmark: string; notYet: number } | undefined;
  let signedAddress: string | undefined;
  const calls: Record<string, unknown>[] = [];
  let bucket: BucketBehavior = { files: [] };
  const buckets: string[] = [];

  const { origin, close } = await serve((request, response) => {
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const url = new URL(request.url ?? "/", origin);

    void (async () => {
      if (
        request.method === "POST" &&
        /^\/client\/v4\/accounts\/[^/]+\/d1\/database\/[^/]+\/export$/.test(url.pathname)
      ) {
        const body = await bodyOf(request);
        calls.push(body);
        const authorization = request.headers.authorization ?? "";
        if (authorization !== `Bearer ${token}` || behavior.refusesToken) {
          // Echo the token to check that the backup command keeps it out of errors.
          return send(403, {
            success: false,
            errors: [{ code: 10000, message: `Authentication error for ${authorization}` }],
            messages: [],
            result: null,
          });
        }
        if (body.current_bookmark === undefined) {
          // A call with no bookmark starts an export.
          running = { bookmark: randomUUID(), notYet: behavior.notYet ?? 0 };
        }
        // A call with one looks at the export that is running, and at no other.
        if (body.output_format !== "polling" || running?.bookmark === undefined) {
          return send(400, MALFORMED);
        }
        if (body.current_bookmark !== undefined && body.current_bookmark !== running.bookmark) {
          return send(400, MALFORMED);
        }
        const at_bookmark = running.bookmark;
        const sendExport = (state: Record<string, unknown>) =>
          send(200, {
            success: true,
            errors: [],
            messages: [],
            result: { success: true, type: "export", at_bookmark, ...state },
          });

        if (behavior.error !== undefined) {
          return sendExport({ success: false, status: "error", error: behavior.error });
        }
        if (running.notYet > 0) {
          running.notYet -= 1;
          return sendExport({ status: "active", messages: ["Uploading part 1"] });
        }
        running = undefined;
        signedAddress = `${origin}/signed/${randomUUID()}.sql?X-Amz-Expires=3600&X-Amz-Signature=${randomUUID().replaceAll("-", "")}`;
        return sendExport({
          status: "complete",
          messages: [],
          result: { filename: "attic.sql", signed_url: signedAddress },
        });
      }

      if (request.method === "GET" && `${origin}${request.url}` === signedAddress) {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        return response.end(behavior.sql);
      }

      const objectsOf =
        /^\/client\/v4\/accounts\/[^/]+\/r2\/buckets\/([^/]+)\/objects(?:\/(.+))?$/.exec(
          url.pathname,
        );
      if (request.method === "GET" && objectsOf !== null) {
        if ((request.headers.authorization ?? "") !== `Bearer ${token}`) {
          return send(403, {
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
            messages: [],
            result: null,
          });
        }
        buckets.push(decodeURIComponent(objectsOf[1]!));
        const key = objectsOf[2] === undefined ? undefined : decodeURIComponent(objectsOf[2]);
        if (key === undefined) {
          const start = Number(url.searchParams.get("cursor") ?? "0");
          const size = Math.min(
            Number(url.searchParams.get("per_page") ?? "1000"),
            bucket.pageSize ?? 1000,
          );
          const page = bucket.files.slice(start, start + size);
          const more = start + size < bucket.files.length;
          return send(200, {
            success: true,
            errors: [],
            messages: [],
            result: page.map((file) => ({
              key: file.key,
              size: file.body.length,
              etag: file.etag ?? createHash("md5").update(file.body).digest("hex"),
              last_modified: "2026-11-05T04:05:41.596Z",
              ...(file.type === undefined ? {} : { http_metadata: { contentType: file.type } }),
              storage_class: "Standard",
            })),
            ...(more
              ? {
                  result_info: { cursor: String(start + size), is_truncated: true, per_page: size },
                }
              : {}),
          });
        }
        const file = bucket.files.find((stored) => stored.key === key);
        if (file === undefined) {
          return send(404, { success: false, errors: [{ code: 10007, message: "Not found" }] });
        }
        const body = Buffer.from(file.body);
        if (bucket.damaged === key) body[0] = (body[0] ?? 0) ^ 0xff;
        response.writeHead(200, { "content-type": file.type ?? "application/octet-stream" });
        return response.end(body);
      }

      return send(404, { success: false, errors: [{ code: 7003, message: "Not found" }] });
    })();
  });

  return {
    apiUrl: `${origin}/client/v4`,
    // Sets what exports do from here on, and forgets the calls so far.
    exportsWill: (next: ExportBehavior) => {
      behavior = next;
      running = undefined;
      signedAddress = undefined;
      calls.length = 0;
    },
    // Every call for an export since `exportsWill`, in order.
    calls: calls as ReadonlyArray<(typeof calls)[number]>,
    // Sets what the bucket holds and does from here on, and forgets the buckets asked for.
    bucketWill: (next: BucketBehavior) => {
      bucket = next;
      buckets.length = 0;
    },
    // The name of the bucket each call to R2 was for, since `bucketWill`.
    buckets: buckets as ReadonlyArray<string>,
    close,
  };
};
