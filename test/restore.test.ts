import { expect } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { unzipSync, zipSync } from "fflate";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB, FILES } from "../alchemy.run.ts";
import { takeBackup } from "../backup/backup.ts";
import { createFile } from "../backup/restore-file.ts";
import { restoreStack } from "../backup/restore.run.ts";
import { insertStatements } from "../household/records.ts";
import { householdStack } from "../household/stack.ts";
import { onDatabase } from "./support/database.ts";
import { startFakeCloudflare } from "./support/fake-cloudflare.ts";
import { afterAll, deploy, deployWith, stack, test } from "./support/harness.ts";
import { callOnWorker } from "./support/mcp-client.ts";
import { ALLOWED_ACCOUNT, tokenFor } from "./support/sign-in.ts";

// The normal test stage survives between runs and may already have records.
vi.hoisted(() => vi.stubEnv("ALCHEMY_TEST_STAGE", `restore_${Date.now()}`));
const folder = mkdtempSync(join(tmpdir(), "attic-restore-"));
afterAll(
  Effect.sync(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }),
);

const receipt = new TextEncoder().encode("Pipewise invoice 1187");
const backup = async (
  sql: string,
  files = [
    { key: "seed/faucet-receipt.pdf", type: "application/pdf", body: receipt },
    { key: "kept-for-undo", body: new Uint8Array([0, 1, 255]) },
  ],
) => {
  const token = "test-backup-token";
  const cloudflare = await startFakeCloudflare(token);
  try {
    cloudflare.exportsWill({ sql });
    cloudflare.bucketWill({ files });
    return await takeBackup({
      apiUrl: cloudflare.apiUrl,
      token,
      accountId: "test-account",
      databaseId: "source",
      bucket: "files",
      folder,
      takenAt: new Date(),
      exportWaitMs: 1,
    });
  } finally {
    await cloudflare.close();
  }
};

const restore = (path: string) => deploy(restoreStack(path), { force: true });
const refusal = (path: string) =>
  restore(path).pipe(
    Effect.as("it went through"),
    Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause))),
  );

test.provider(
  "a late file survives on local R2 and the signed cloud request requires an absent key",
  (stage) =>
    stage.deploy(
      Effect.gen(function* () {
        const files = yield* FILES;
        const Race = Alchemy.Action(
          "Race",
          Effect.gen(function* () {
            const bucket = yield* Cloudflare.R2.ReadWriteBucket(files);
            const name = yield* files.bucketName;
            return Effect.fnUntraced(function* () {
              const file = { key: "seed/two words.pdf", body: receipt, type: "application/pdf" };
              const attempt = (bucketName: string) =>
                createFile(bucket, { bucketName, accountId: "test-account" }, file).pipe(
                  Effect.as("overwritten"),
                  Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause))),
                );
              expect((yield* bucket.list({ limit: 1 })).objects).toHaveLength(0);
              yield* bucket.put(file.key, "another writer");
              expect(yield* attempt(yield* name)).toContain("not overwritten");
              const kept = yield* bucket.get(file.key);
              expect(yield* kept!.text()).toBe("another writer");

              // Inspect a real signed request, but never send it to an account.
              vi.stubEnv("ATTIC_RESTORE_ACCESS_KEY_ID", "fixture-id");
              vi.stubEnv("ATTIC_RESTORE_SECRET_ACCESS_KEY", "fixture-secret");
              const put = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValue(new Response(null, { status: 412 }));
              try {
                expect(yield* attempt("new-bucket")).toContain("not overwritten");
                expect(put).toHaveBeenCalledTimes(1);
                const request = put.mock.calls[0]![0] as Request;
                expect(request.method).toBe("PUT");
                expect(request.url).toBe(
                  "https://test-account.r2.cloudflarestorage.com/new-bucket/seed/two%20words.pdf",
                );
                expect(request.headers.get("if-none-match")).toBe("*");
                expect(request.headers.get("authorization")).toContain("if-none-match");
                expect(request.headers.get("content-type")).toBe(file.type);
              } finally {
                put.mockRestore();
              }
              return { checked: true };
            });
          }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketLocal)),
        );
        return yield* Race({});
      }),
    ),
  { timeout: 30_000 },
);

const migrationHistory = () => {
  let sql = "CREATE TABLE __alchemy_migrations (id INTEGER PRIMARY KEY, name TEXT, hash TEXT);\n";
  return readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      const migration = readFileSync(join("migrations", name), "utf8");
      const hash = createHash("sha256").update(migration).digest("hex");
      sql += `${migration}\nINSERT INTO __alchemy_migrations (name, hash) VALUES ('${name}', '${hash}');\n`;
      return { name, hash, sql };
    });
};

test(
  "older backups reach today's schema only along the stage's own migration history",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const token = yield* Effect.promise(() => tokenFor(url!, ALLOWED_ACCOUNT));
    for (const [i, { name, hash, sql }] of migrationHistory().entries()) {
      if (name === "0005_dishes.sql") {
        const interest = yield* Effect.promise(() =>
          backup(
            `${sql}
          INSERT INTO restaurants (id, name, address) VALUES ('r', 'Cafe', 'Main');
          INSERT INTO dishes (id, restaurant_id, name) VALUES ('d', 'r', 'Soup');
          INSERT INTO family_members (id, name) VALUES ('m', 'Sam');
          INSERT INTO dish_interests (id, dish_id, family_member_id, requested_on) VALUES ('i', 'd', 'm', '2026');`,
            [],
          ),
        );
        expect(yield* refusal(interest.path)).toContain("would discard dish_interests");
      }
      if (![4, 7, 8, 10].includes(i + 1)) continue;
      if (i === 3) {
        const bad = yield* Effect.promise(() => backup(sql.replace(hash, "different"), []));
        expect(yield* refusal(bad.path)).toContain("incompatible migrations");
      }
      const old = yield* Effect.promise(() =>
        backup(`${sql}INSERT INTO properties (id, name) VALUES ('old', 'House ${i + 1}');`, []),
      );
      yield* restore(old.path);
      const { result } = yield* Effect.promise(() =>
        callOnWorker(url!, token, "query", {
          sql: "SELECT name, (SELECT count(*) FROM dining_reviews) AS reviews FROM properties",
        }),
      );
      expect(JSON.parse(result!.content[0].text).rows).toEqual([
        { name: `House ${i + 1}`, reviews: 0 },
      ]);
      yield* onDatabase("DELETE FROM properties WHERE id = 'old'");
    }
  }),
  { timeout: 30_000 },
);

test(
  "a priced meal survives restore and undo of an old Order correction without bringing back prices",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const token = yield* Effect.promise(() => tokenFor(url!, ALLOWED_ACCOUNT));
    const { sql } = migrationHistory().find(({ name }) => name === "0011_save_retries.sql")!;
    const old = yield* Effect.promise(() =>
      backup(
        `${sql}
        INSERT INTO restaurants (id, name, address) VALUES ('r', 'Cafe', 'Main');
        INSERT INTO family_members (id, name) VALUES ('m', 'Sam');
        INSERT INTO dishes (id, restaurant_id, name, description, price_cents)
          VALUES ('d', 'r', 'Soup', 'With sourdough', 950);
        INSERT INTO visits (id, restaurant_id, date) VALUES ('v', 'r', '2025-03-14');
        INSERT INTO orders (id, visit_id, dish_id, name, description, price_cents)
          VALUES ('o', 'v', 'd', 'Daily soup', 'With crackers', 825);
        INSERT INTO order_members (order_id, family_member_id) VALUES ('o', 'm');
        INSERT INTO reviews (id, order_id, family_member_id, rating, observations, repeat)
          VALUES ('review', 'o', 'm', 4.2, 'Lots of dill', 'yes');
        INSERT INTO changes (id, tool) VALUES ('correction', 'log_visit');
        INSERT INTO change_records (change_id, entity_type, entity_id, before, after)
          SELECT 'correction', 'order', 'o',
                 json_set(snapshot, '$.description', 'With toast', '$.price_cents', 800), snapshot
            FROM (SELECT json_object('id', id, 'visit_id', visit_id, 'dish_id', dish_id,
                         'name', name, 'description', description, 'price_cents', price_cents,
                         'modifications', modifications, 'data', json(data), 'created_at', created_at,
                         'updated_at', updated_at, 'ordered_by', json_array('m'), 'tasted_by', json_array()) AS snapshot
                    FROM orders WHERE id = 'o');`,
        [],
      ),
    );
    yield* restore(old.path);
    yield* Effect.promise(async () => {
      const call = async (tool: string, input: unknown) => {
        const { result } = await callOnWorker(url!, token, tool, input);
        const text = result!.content[0].text;
        expect(result!.isError, text).not.toBe(true);
        return JSON.parse(text);
      };
      const checkMeal = async (description: string) => {
        const dishes = await call("query", { sql: "SELECT * FROM dishes" });
        expect(dishes.rows).toMatchObject([
          { id: "d", name: "Soup", description: "With sourdough" },
        ]);
        expect(dishes.rows).not.toHaveProperty("0.price_cents");
        const orders = await call("query", { sql: "SELECT * FROM dining_orders" });
        expect(orders.rows).toMatchObject([{ id: "o", description }]);
        expect(orders.rows).not.toHaveProperty("0.price_cents");
        const visit = await call("get_record", { type: "visit", id: "v" });
        expect(visit).toMatchObject({
          date: "2025-03-14",
          restaurant_id: "r",
          orders: [
            {
              id: "o",
              dish_id: "d",
              dish: "Soup",
              name: "Daily soup",
              description,
              ordered_by: [{ id: "m", name: "Sam" }],
              reviews: [
                { family_member_id: "m", rating: 4.2, observations: "Lots of dill", repeat: "yes" },
              ],
            },
          ],
        });
        expect(visit).not.toHaveProperty("orders.0.price");
      };
      await checkMeal("With crackers");
      expect(await call("undo", { change_id: "correction" })).toMatchObject({
        restored: [{ type: "order", id: "o" }],
      });
      await checkMeal("With toast");
    }).pipe(
      Effect.ensuring(
        Effect.orDie(
          onDatabase(
            "DELETE FROM changes WHERE id = 'correction' OR undoes = 'correction'",
            "DELETE FROM dining_reviews WHERE id = 'review'",
            "DELETE FROM dining_orders WHERE id = 'o'",
            "DELETE FROM dining_visits WHERE id = 'v'",
            "DELETE FROM dishes WHERE id = 'd'",
            "DELETE FROM restaurants WHERE id = 'r'",
            "DELETE FROM family_members WHERE id = 'm'",
          ),
        ),
      ),
    );
  }),
  { timeout: 30_000 },
);

test.provider(
  "a backup of one D1 opens its Receipt through a fresh Worker's signed link",
  (source) =>
    Effect.gen(function* () {
      const { url } = yield* stack;
      const sql = yield* source.deploy(
        Effect.gen(function* () {
          yield* DB;
          const Export = Alchemy.Action(
            "Export",
            Effect.gen(function* () {
              const db = yield* Cloudflare.D1.QueryDatabase(DB);
              return () =>
                Effect.gen(function* () {
                  yield* db.batch(
                    insertStatements.map(({ sql, params }) => db.prepare(sql).bind(...params)),
                  );
                  const dump = yield* db
                    .prepare("PRAGMA miniflare_d1_export(?,?,?);")
                    .bind(0, 0)
                    .all<string[]>();
                  return dump.results[0]!.join("\n");
                });
            }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseLocal)),
          );
          return yield* Export({});
        }),
      );
      const { path, manifest } = yield* Effect.promise(() => backup(sql));
      const corrupt = join(folder, "bad.zip");
      const entries = unzipSync(readFileSync(path));
      // A bit flip in either entry still leaves valid SQL, JSON, byte sizes and counts.
      for (const text of ["Maple Street house", '"source"']) {
        const bytes = Buffer.from(zipSync(entries, { level: 0 }));
        const at = bytes.indexOf(text);
        expect(at).toBeGreaterThan(0);
        bytes[at + 1] = bytes[at + 1]! ^ 1;
        writeFileSync(corrupt, bytes);
        expect(yield* refusal(corrupt)).toContain("CRC");
      }
      const database = { ...manifest.database, rows: { ...manifest.database.rows, items: 0 } };
      writeFileSync(
        corrupt,
        zipSync({
          ...entries,
          "manifest.json": new TextEncoder().encode(JSON.stringify({ ...manifest, database })),
        }),
      );
      expect(yield* refusal(corrupt)).toContain("row count for items");
      entries["files/kept-for-undo"] = new Uint8Array([0, 1, 254]);
      writeFileSync(corrupt, zipSync(entries));
      expect(yield* refusal(corrupt)).toContain("MD5");

      yield* onDatabase("INSERT INTO properties (id, name) VALUES ('here', 'Here')");
      expect(yield* refusal(path)).toContain("fresh stage");
      yield* onDatabase(
        "DELETE FROM properties WHERE id = 'here'",
        "INSERT INTO changes (id, tool) VALUES ('there', 'save_item')",
      );
      expect(yield* refusal(path)).toContain("fresh stage");
      yield* onDatabase(
        "DELETE FROM changes WHERE id = 'there'",
        "INSERT INTO categories (id, name) VALUES ('extra', 'Extra')",
      );
      expect(yield* refusal(path)).toContain("fresh stage");
      yield* onDatabase(
        "DELETE FROM categories WHERE id = 'extra'",
        "UPDATE categories SET data = '{\"custom\":1}' WHERE id = 'tools'",
      );
      expect(yield* refusal(path)).toContain("fresh stage");
      yield* onDatabase("UPDATE categories SET data = '{}' WHERE id = 'tools'");

      expect(yield* restore(path)).toEqual({
        tablesChecked: Object.keys(manifest.database.rows).filter(
          (name) => name !== "__alchemy_migrations",
        ).length,
        filesChecked: 2,
        documentsWithoutFile: manifest.documents_without_a_file.length,
      });
      yield* deployWith();
      yield* Effect.promise(async () => {
        const token = await tokenFor(url!, ALLOWED_ACCOUNT);
        const { result } = await callOnWorker(url!, token, "get_document_link", {
          id: "seed-doc-faucet-receipt",
        });
        const { link } = JSON.parse(result!.content[0].text);
        const file = await fetch(link);
        expect(file.status).toBe(200);
        expect(file.headers.get("content-type")).toBe("application/pdf");
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(receipt);
      });

      // A stopped restore can leave just the files. Do not overwrite them on a retry.
      yield* deploy(householdStack("remove"), { force: true });
      expect(yield* refusal(path)).toContain("bucket already has files");
    }),
  { timeout: 30_000 },
);
