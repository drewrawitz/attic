import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import { stack, test } from "./support/harness.ts";
import { callOnWorker } from "./support/mcp-client.ts";
import { backup, client, migrationHistory, restore } from "./support/restore.ts";
import { ALLOWED_ACCOUNT, tokenFor } from "./support/sign-in.ts";

// Each restore with files needs its own empty bucket as well as a fresh database.
vi.hoisted(() => vi.stubEnv("ALCHEMY_TEST_STAGE", `renames_${Date.now()}`));

const renamed: Record<string, string> = {
  projects: "property_projects",
  project_spaces: "property_project_spaces",
  quotes: "project_quotes",
  schedules: "maintenance_schedules",
  visits: "dining_visits",
  visit_attendees: "dining_visit_attendees",
  orders: "dining_orders",
  order_members: "dining_order_members",
  order_tasters: "dining_order_tasters",
  reviews: "dining_reviews",
};

const category = { id: "cycles", name: "Cycles", idempotency_key: "cycles" };
const quote = { project: "id-0001", vendor: "Bright", amount: 125, idempotency_key: "quote" };
const lunch = {
  idempotency_key: "lunch",
  restaurant: "cafe",
  date: "2026-11-10",
  attendees: ["id1", "id2", "id3"],
  orders: [
    {
      name: "Soup",
      description: "With toast",
      ordered_by: ["id1"],
      tasted_by: ["id2", "id3"],
      reviews: [
        { family_member: "id1", rating: 4.5 },
        { family_member: "id2", rating: 4 },
        { family_member: "id3", rating: 2 },
      ],
    },
    { name: "Tea" },
  ],
};

test(
  "a backup from 0012 keeps its records, files, retries and undo history through the renames",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const { sql } = migrationHistory().find(
      ({ name }) => name === "0012_remove_dining_prices.sql",
    )!;
    const source = sql + readFileSync("test/support/before-0013.sql", "utf8");
    const menu = new TextEncoder().encode("Soup menu");
    const { path, manifest } = yield* Effect.promise(() =>
      backup(source, [{ key: "menu", body: menu, type: "application/pdf" }]),
    );
    const original = readFileSync(path);
    expect(yield* restore(path)).toMatchObject({ filesChecked: 1, documentsWithoutFile: 0 });
    expect(readFileSync(path)).toEqual(original);

    yield* Effect.promise(async () => {
      const token = await tokenFor(url!, ALLOWED_ACCOUNT);
      const call = client(url!, token);
      const query = async (sql: string) => (await call("query", { sql })).rows;
      const refused = async (tool: string, input: unknown) => {
        const { result } = await callOnWorker(url!, token, tool, input);
        expect(result?.isError).toBe(true);
        return result!.content[0].text;
      };
      const schema = await call("get_schema", {});
      const tables = schema.tables.map(({ name }: { name: string }) => name);
      const views = schema.views.map(({ name }: { name: string }) => name);
      for (const [old, current] of Object.entries(renamed)) {
        expect(manifest.database.rows[old]).toBeGreaterThan(0);
        expect(tables).toContain(current);
        expect([...tables, ...views]).not.toContain(old);
      }
      expect(await query("SELECT * FROM pragma_foreign_key_check")).toEqual([]);
      expect(await query(schema.dining_comparison.sql)).toEqual([
        { dish_id: "id-0007", name: "Soup", plates: 1 },
      ]);
      expect(await call("search", { words: "Bright", types: ["project"] })).toMatchObject({
        results: [{ id: "id-0001" }],
      });
      expect(await call("get_record", { type: "project", id: "id-0001" })).toMatchObject({
        spaces: [{ id: "space" }],
        quotes: [{ id: "id-0003", amount: 125 }],
        work: [{ id: "w" }],
      });
      expect(await call("get_record", { type: "work", id: "w" })).toMatchObject({
        schedule_id: "check",
        schedule: "Check lights",
        project: "Lighting",
      });
      expect(await call("get_record", { type: "work", id: "away" })).toMatchObject({
        property_id: null,
        items: [{ id: "bike" }],
      });
      const { link } = await call("get_document_link", { id: "menu" });
      const file = await fetch(link);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("application/pdf");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(menu);

      const before = new DatabaseSync(":memory:");
      try {
        before.exec(source);
        const retries = {
          save_property_project: {
            title: "Lighting",
            spaces: ["Kitchen"],
            idempotency_key: "lights",
          },
          save_project_quote: quote,
          save_item_category: category,
          log_dining_visit: lunch,
        };
        for (const [tool, input] of Object.entries(retries)) {
          const saved = before
            .prepare("SELECT id, save_result FROM changes WHERE idempotency_key = ?")
            .get(input.idempotency_key)!;
          expect(await call(tool, input)).toMatchObject({
            change_id: saved.id,
            ...JSON.parse(String(saved.save_result)),
            replayed: true,
          });
        }
        expect(await refused("save_vendor", category)).toContain("save_item_category");
        expect(
          await refused("log_dining_visit", { ...lunch, orders: [...lunch.orders].reverse() }),
        ).toContain("log_dining_visit");

        // Neither restore nor replay may write a Change or alter the original snapshots.
        for (const old of Object.keys(manifest.database.rows)) {
          if (old === "__alchemy_migrations") continue;
          expect(await query(`SELECT * FROM ${renamed[old] ?? old} ORDER BY rowid`), old).toEqual(
            before.prepare(`SELECT * FROM ${old} ORDER BY rowid`).all(),
          );
        }
        for (const view of ["current_properties", "inventory", "item_in_category", "work_log"]) {
          const select = `SELECT * FROM ${view} ORDER BY 1, 2`;
          expect(await query(select), view).toEqual(before.prepare(select).all());
        }
      } finally {
        before.close();
      }

      const corrected = {
        id: "id-0008",
        description: "With crackers",
        ordered_by: [{ id: "id1" }, { id: "id2" }],
        tasted_by: [{ id: "id3" }],
        reviews: [{ rating: 4.5 }, { rating: 4 }, { rating: 2 }],
        documents: [{ id: "menu" }],
      };
      expect(await call("get_dining_history", { restaurant: "cafe" })).toMatchObject({
        visits: [{ id: "id-0006", orders: [corrected, { id: "id-0013" }] }],
      });
      const order = () => call("get_record", { type: "order", id: corrected.id });
      const undo = (change_id: string) => call("undo", { change_id });
      const reversed = await undo("id-0015");
      expect(await order()).toMatchObject({
        ...corrected,
        description: "With toast",
        ordered_by: [{ id: "id1" }],
        tasted_by: [{ id: "id2" }, { id: "id3" }],
      });
      await undo(reversed.change_id);
      expect(await order()).toMatchObject(corrected);
      const edit = {
        id: "id-0006",
        orders: [{ id: corrected.id, description: "With bread" }],
        idempotency_key: "edit",
      };
      const later = await call("log_dining_visit", edit);
      expect(await call("log_dining_visit", edit)).toMatchObject({
        replayed: true,
        change_id: later.change_id,
      });
      expect(await refused("undo", { change_id: "id-0015" })).toContain(later.change_id);
      expect(await order()).toMatchObject({
        description: "With bread",
        changes: expect.arrayContaining([
          expect.objectContaining({ id: later.change_id, tool: "log_dining_visit" }),
        ]),
      });

      await undo("id-0004");
      expect(await call("save_project_quote", quote)).toMatchObject({
        replayed: true,
        change_id: "id-0004",
      });
      expect(await query("SELECT * FROM project_quotes")).toEqual([]);
    });
  }),
  { timeout: 30_000 },
);
