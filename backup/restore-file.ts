import type * as Cloudflare from "@alchemy.run/cloudflare";
import { AwsClient } from "aws4fetch";
import * as Effect from "effect/Effect";
import { isReference } from "../one-password.ts";

// Alchemy's native binding forwards onlyIf. Its HTTP client drops it, so use R2's
// conditional S3 PutObject on deployed stages. Never retry with an unconditional put.
export const createFile = Effect.fnUntraced(function* (
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  destination: { bucketName: string; accountId: string },
  file: { key: string; body: Uint8Array; type: string | null },
) {
  const { key, body, type } = file;
  const { bucketName, accountId } = destination;
  const conflict = new Error(
    "An R2 file appeared during restore. It was not overwritten. Check the stage.",
  );
  if (bucketName.startsWith("dev:")) {
    const created = yield* bucket.put(key, body, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: type ? { contentType: type } : {},
    });
    if (!created) throw conflict;
    return;
  }
  const accessKeyId = process.env.ATTIC_RESTORE_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.ATTIC_RESTORE_SECRET_ACCESS_KEY?.trim();
  if (
    !accessKeyId ||
    !secretAccessKey ||
    isReference(accessKeyId) ||
    isReference(secretAccessKey)
  ) {
    throw new Error(
      "Set ATTIC_RESTORE_ACCESS_KEY_ID and ATTIC_RESTORE_SECRET_ACCESS_KEY for the new R2 bucket. See docs/restore.md.",
    );
  }
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    service: "s3",
    region: "auto",
    retries: 0,
  });
  const path = key.split("/").map(encodeURIComponent).join("/");
  const url = `https://${accountId}.r2.cloudflarestorage.com/${bucketName}/${path}`;
  if (new URL(url).pathname !== `/${bucketName}/${path}`) throw new Error("Invalid R2 file path.");
  const response = yield* Effect.promise(() =>
    client.fetch(url, {
      method: "PUT",
      headers: { "If-None-Match": "*", ...(type && { "Content-Type": type }) },
      body: new Uint8Array(body),
      redirect: "error",
    }),
  );
  if (response.status === 412) throw conflict;
  if (!response.ok)
    throw new Error(
      `R2 refused to create a file (${response.status}). Check the restore credentials and stage.`,
    );
});
