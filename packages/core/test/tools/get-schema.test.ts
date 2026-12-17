import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { GONE_STATUSES } from "../../src/item.ts";
import { SHAPES } from "../../src/records.ts";
import { getSchema } from "../../src/tools/get-schema.ts";
import { call } from "../call.ts";
import { checkList, migratedSchema, migrations, TestDatabase } from "../TestDatabase.ts";

interface Definition {
  readonly name: string;
  readonly sql: string;
}

// What a client reads when it calls get_schema.
interface Published {
  readonly tables: ReadonlyArray<Definition>;
  readonly views: ReadonlyArray<Definition>;
  readonly categories: ReadonlyArray<Category>;
  readonly data_keys: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly status_meanings: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly from_property_keys: ReadonlyArray<string>;
  readonly partial_dates: string;
  readonly conventions: string;
}

interface Category {
  readonly id: string;
  readonly name: string;
  readonly expects: ReadonlyArray<string>;
  readonly children: ReadonlyArray<Category>;
}

const published = call(getSchema, {}).pipe(Effect.map(({ text }) => JSON.parse(text) as Published));

const names = (definitions: ReadonlyArray<Definition>) =>
  definitions.map(({ name }) => name).sort();

it.effect("get_schema returns every table and view left after migrations, and no others", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const expected = yield* migratedSchema;
    // D1 and Alchemy keep tables of their own beside Attic's.
    yield* sql`CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB)`;
    yield* sql`CREATE TABLE __alchemy_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL)`;

    const { tables, views } = yield* published;

    expect(names(tables)).toEqual(expected.tables);
    expect(names(views)).toEqual(expected.views);
    expect(tables.find(({ name }) => name === "properties")?.sql).toMatch(
      /^CREATE TABLE properties \(\n {2}id {10}TEXT PRIMARY KEY,/,
    );
    expect(views.find(({ name }) => name === "current_properties")?.sql).toMatch(
      /^CREATE VIEW current_properties AS\nSELECT \* FROM properties/,
    );
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "get_schema returns the Category tree, a child under its parent, with what each expects",
  () =>
    Effect.gen(function* () {
      const { categories } = yield* published;

      expect(categories.find(({ id }) => id === "electronics")).toEqual({
        id: "electronics",
        name: "Electronics",
        expects: ["brand", "model", "serial"],
        children: [
          { id: "audio-video", name: "Audio and video", expects: [], children: [] },
          { id: "computers", name: "Computers", expects: [], children: [] },
          { id: "networking", name: "Networking", expects: [], children: [] },
        ],
      });
      // A child is listed under its parent only, not a second time at the top.
      expect(categories.map(({ id }) => id)).not.toContain("computers");
      expect(categories.map(({ id }) => id)).toContain("other");
    }).pipe(Effect.provide(TestDatabase)),
);

const ids = (categories: ReadonlyArray<Category>): ReadonlyArray<string> =>
  categories.flatMap((category) => [category.id, ...ids(category.children)]);

// Nothing in the schema stops two Categories from being each other's parent.
it.effect("get_schema lists every Category once, even when parents form a loop", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // power-tools already sits under tools, so this closes a loop.
    yield* sql`UPDATE categories SET parent_id = 'power-tools' WHERE id = 'tools'`;
    const all = yield* sql<{ id: string }>`SELECT id FROM categories ORDER BY id`;

    const { categories } = yield* published;

    expect([...ids(categories)].sort()).toEqual(all.map(({ id }) => id));
  }).pipe(Effect.provide(TestDatabase)),
);

// The list on issue 3, with the shapes it gives for the keys that hold more than one value.
it.effect("get_schema publishes the well-known data keys for each kind of record", () =>
  Effect.gen(function* () {
    const { data_keys } = yield* published;

    const keys = Object.fromEntries(
      Object.entries(data_keys).map(([record, described]) => [record, Object.keys(described)]),
    );
    expect(keys).toEqual({
      item: [
        "brand",
        "model",
        "serial",
        "warranty_until",
        "return_until",
        "applecare_add_until",
        "parts",
        "year",
        "trim",
        "vehicle_specs",
        "vehicle",
        "registration_expires",
        "quantity",
        "condition",
        "listing",
        "sold_to",
        "donated_to",
        "claim_number",
      ],
      space: ["sqft", "paint", "flooring", "counters"],
      property: ["lease_until", "sqft", "paint", "flooring"],
      work: ["permit", "payments", "replaced", "next_due", "odometer_miles", "vehicle_service"],
      vendor: ["phone", "email", "url"],
      category: ["expects"],
      project: ["goal"],
      quote: ["includes"],
      restaurant: ["cuisine", "neighborhood", "menu_url", "url", "phone"],
      family_member: ["dining"],
      dish: ["course"],
      visit: ["occasion", "service"],
    });

    const missingFrom = (text: string | undefined, words: ReadonlyArray<string>) =>
      words.filter((word) => !text?.includes(word));
    expect(
      missingFrom(data_keys.family_member?.dining, ["likes", "dislikes", "preparation", "slug"]),
    ).toEqual([]);
    expect(missingFrom(data_keys.item?.parts, ["slug", "name", "part_number", "next_due"])).toEqual(
      [],
    );
    expect(
      missingFrom(data_keys.item?.vehicle_specs, ["value", "source", "applies_to", "checked_on"]),
    ).toEqual([]);
    expect(
      missingFrom(data_keys.item?.vehicle, [
        "current first",
        "registrations",
        "plate",
        "state",
        "issued_on",
        "expires_on",
        "titles",
        "number",
        "received",
        "liens",
        "odometer_miles",
      ]),
    ).toEqual([]);
    expect(
      missingFrom(data_keys.work?.vehicle_service, ["purpose", "services", "slug", "description"]),
    ).toEqual([]);
    expect(missingFrom(data_keys.item?.listing, ["where", "asking_cents", "url"])).toEqual([]);
    expect(
      missingFrom(data_keys.space?.paint, [
        "walls",
        "trim",
        "ceiling",
        "brand",
        "color",
        "code",
        "sheen",
      ]),
    ).toEqual([]);
    expect(data_keys.property?.paint).toContain("A Space's own entry wins");
  }).pipe(Effect.provide(TestDatabase)),
);

// A Space shows what its Property has under these keys, and under no other (ADR 0015). A key
// that is marked and not listed would show on every Space with nothing to say what it holds.
it.effect(
  "get_schema says which of a Property's keys a Space shows, each one a well-known key",
  () =>
    Effect.gen(function* () {
      const { data_keys, from_property_keys } = yield* published;

      expect(from_property_keys).toEqual(["paint", "flooring"]);
      expect(Object.keys(data_keys.property ?? {})).toEqual(
        expect.arrayContaining([...from_property_keys]),
      );
      // The text for a key says it too, and the text for one that stays on the Property does not.
      const saysSo = Object.entries(data_keys.property ?? {})
        .filter(([, text]) => text.includes("`from_property`"))
        .map(([key]) => key);
      expect(saysSo.sort()).toEqual([...from_property_keys].sort());
      // A Space has a `sqft` of its own, so the Property's says whose size it is.
      expect(data_keys.property?.sqft).toContain("the whole Property");
    }).pipe(Effect.provide(TestDatabase)),
);

// A table's CHECK list says which statuses there are, and not what they mean. A status with no
// meaning, or a meaning for one the table does not allow, would send a client's SQL after rows
// that cannot be there.
it.effect("get_schema says what each status means, for the statuses each table allows", () =>
  Effect.gen(function* () {
    const { status_meanings } = yield* published;

    expect(Object.keys(status_meanings)).toEqual(["item", "project", "document"]);
    for (const [type, meanings] of Object.entries(status_meanings)) {
      const { table } = SHAPES[type as keyof typeof SHAPES];
      expect(Object.keys(meanings), type).toEqual(yield* checkList(table, "status"));
    }
    // A Gone Item's status says so first, and no other status does.
    const saysGone = Object.entries(status_meanings.item ?? {})
      .filter(([, meaning]) => meaning.startsWith("Gone:"))
      .map(([status]) => status);
    expect(saysGone).toEqual(GONE_STATUSES);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("get_schema warns that comparing dates as plain text misses Partial dates", () =>
  Effect.gen(function* () {
    const { partial_dates } = yield* published;

    expect(partial_dates).toContain("date >= '2023-03'");
    expect(partial_dates).toContain("a row dated '2023'");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("get_schema keeps the original conventions with today's table names", () =>
  Effect.gen(function* () {
    const lines = migrations[0]!.split("\n");
    const header = lines
      .slice(
        0,
        lines.findIndex((line) => !line.startsWith("--")),
      )
      .map((line) => line.replace(/^-- ?/, ""));

    const { conventions } = yield* published;

    // The header's first line is the file's name. The conventions are everything after it.
    expect(header.slice(0, 2)).toEqual(["0001_init.sql", ""]);
    expect(conventions).toBe(
      header.slice(2).join("\n").replace("and projects", "and property_projects"),
    );
  }).pipe(Effect.provide(TestDatabase)),
);
