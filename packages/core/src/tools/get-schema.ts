import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { DocumentStatus } from "../document.ts";
import type { ItemStatus } from "../item.ts";
import { formatRow } from "../output.ts";
import type { ProjectStatus } from "../project.ts";
import { defineTool, NoInput } from "../tool.ts";

// SQLite drops the header of 0001_init.sql. Publish it with the table name from 0013.
const CONVENTIONS = `Vocabulary: see GLOSSARY.md. Property, Space, Item, Fixture, Belonging, Work, Project,
Quote, Vendor, Schedule, Document, Note, and Change mean what it says there.

Shape: a thin typed spine plus a \`data\` JSON object on every record (ADR 0002).
  * Typed columns are only for things code joins, filters, sums, or branches on:
    ids, links between records, kind/status, dates, money.
  * Everything descriptive goes in \`data\`, in whatever shape fits the thing.
    A water heater, a room, and a lease don't need the same fields.
  * When a tool starts to branch on a \`data\` key, promote it with a generated column:
      ALTER TABLE items ADD COLUMN filter_part AS (json_extract(data, '$.filter_part'));
    No data migration, and it can be indexed. brand, model, serial, and warranty_until
    below are examples.

Conventions:
  ids are TEXT (ULIDs, so they sort by creation time)
  money is INTEGER cents, in the one currency the deployment is configured for
  dates are ISO text and may be partial: '2023', '2023-06', or '2023-06-12'.
    A partial date stands for the whole period it names. Text comparison sorts them,
    but '2023' < '2023-03-01', so a plain "date >= '2023-03'" misses year-only rows.
  timestamps are full UTC ISO strings
  names that tools look records up by (properties, spaces, vendors) ignore case
  CHECK lists exist only where code branches on the value; everything else is free text.

Conventions inside \`data\`:
  writes are JSON merge patches (json_patch): keys merge, null removes a key, and an
    array is replaced whole. So a list that gets edited one entry at a time is an
    object keyed by a slug, not an array.
  money is integer cents under a key ending in _cents
  dates follow the same partial ISO rule
  key names come from the well-known list that the get_schema tool publishes

Deleting: a row that other rows point at can't be deleted until they are re-pointed.
That is why references to vendors, spaces, categories, and property_projects have no
ON DELETE action. Properties are never deleted.

No FTS5 table on purpose (ADR 0003): D1 can't export a database with virtual tables,
and a household's data is small enough that LIKE over text + data is instant.`;

const PARTIAL_DATES =
  "Comparing dates as plain text misses Partial dates. A Partial date stands for the whole period it names, but `date >= '2023-03'` skips a row dated '2023'. To catch it, add `OR date = '2023'`.";

/**
 * The well-known `data` keys for each kind of record, with what each one holds. `data` takes
 * any key. Reaching for these first is what keeps one fact from ending up under three names.
 */
export const DATA_KEYS = {
  item: {
    brand: "Who makes it.",
    model: "The exact model, as the maker writes it.",
    serial: "The serial number.",
    warranty_until: "When the warranty runs out. May be a Partial date.",
    return_until: "Last date to return the Item. May be a Partial date.",
    applecare_add_until: "Last date to add AppleCare coverage. May be a Partial date.",
    parts:
      "The Item's current Parts, keyed by slug. Keep `name`, `size` and the manufacturer's `part_number` distinct. A tire size alone is not a part number. A Part's `next_due` is a reported date, possibly a Partial date, not a Schedule.",
    year: "The vehicle's model year, when known.",
    trim: "The vehicle's trim or configuration.",
    vehicle_specs:
      'Specifications by slug, e.g. {"driver-wiper":{"value":"24 in","source":"Owner manual, p. 95","applies_to":"2024 LX","checked_on":"2026-06-12"}}. Cite the source as text, not a record id. Keep reported facts distinct from manual specifications and installed Parts. Research only on request and use save_item only with approval. Surface conflicting evidence before changing a fact.',
    vehicle:
      "Two independent lists, current first. registrations: state, plate, issued_on, expires_on. titles: state, number (text), issued_on, received (boolean), liens (count), odometer_miles (title only). Omit unknown fields and keep Partial dates. Read the Item before save_item because each list replaces the whole list. Prepend a changed state or plate, or a newly issued title. Correct errors and mark a title received in place. A renewal changes only registrations[0].expires_on.",
    registration_expires:
      "Legacy Item expiration when there is no registrations list. When organizing it, keep the date on the matching registration and send this key as null in the same save.",
    quantity: "How many pieces a matching set has. The set is one Item, priced as a whole.",
    condition: "The state it is in, such as good.",
    listing: "Where it is for sale, as an object with `where`, `asking_cents`, and `url`.",
    sold_to: "Who bought it.",
    donated_to: "Who it was given to.",
    claim_number: "The insurance claim number, for an Item that was lost, stolen, or destroyed.",
  },
  space: {
    sqft: "Its size in square feet.",
    paint:
      "An object keyed by surface: `walls`, `trim`, `ceiling`. Each surface has `brand`, `color`, `code`, and `sheen`.",
    flooring: "What the floor is, such as its type and when it was installed.",
    counters: "What the counters are.",
  },
  property: {
    lease_until:
      "When the lease runs out. May be a Partial date. It is not the Property's end date.",
    sqft: "The size of the whole Property in square feet. A Space's `sqft` is that Space's own size.",
    paint:
      "Paint that is the same in every Space, such as the trim, in the same shape as a Space's. A Space shows it as `from_property`. A Space's own entry wins, surface by surface.",
    flooring:
      "The floor that is the same in every Space, in the same shape as a Space's. A Space with no flooring of its own shows it as `from_property`.",
  },
  work: {
    permit: "The permit number.",
    payments: "The payments made for the Work.",
    replaced: "What was replaced.",
    next_due: "A reported date for follow-up, possibly a Partial date, not a Schedule.",
    odometer_miles:
      "A finite nonnegative number observed on dated Work for one Item. Older data.odometer needs data.odometer_unit of mi or miles on that same Work. If both readings are present they must agree.",
    vehicle_service:
      "Reserved for log_vehicle_service. One off-site visit has a purpose (service or paperwork) independent of Work kind. Each performed entry in services has a unique lowercase slug such as oil-change or tire-rotation, optional verbatim description, installed_part (slug, name, brand, model, size, part_number, data) and benefits (service and description). Paperwork can record registration_expires. The Work date determines which facts become current. If asked, resolve_current names each ambiguous fact and whether to use_new. Correct sourced values by Work id. " +
      "Keep recommendations separate: original description, optional service (reuse the performed slug), next_due, at_miles or in_miles, whichever_first and declined. Never copy a recommendation into Work data.next_due. Sending services or recommendations replaces that whole list, including any benefits within services.",
  },
  vendor: {
    phone: "A phone number to reach them on.",
    email: "An email address to reach them at.",
    url: "Their website.",
  },
  category: {
    expects:
      "The `data` keys an Item in the Category should have, as a list of names. An Item is expected to have the keys of every Category it sits under, parents included.",
  },
  project: {
    goal: "What the Project is for, in a sentence.",
  },
  quote: {
    includes: "What the amount covers.",
  },
  restaurant: {
    cuisine: "What this Restaurant serves.",
    neighborhood: "The neighborhood of this branch.",
    menu_url: "A verified link to this branch's menu.",
    url: "The Restaurant's website.",
    phone: "The phone number of this branch.",
  },
  family_member: {
    dining:
      'Stated tastes only: `likes`, `dislikes` and `preparation`, each keyed by slug, such as {"preparation":{"sauce":"on the side"}}. Set one slug to null to remove it. Never infer a preference from a Review.',
  },
  dish: {
    course: "The course or menu section, such as appetizer, drinks or specials.",
  },
  visit: {
    occasion: "What brought everyone together for this meal.",
    service: "Observations about the service on this Visit.",
  },
};

/**
 * The keys of a Property's `data` that are marked as holding a fact that is the same in every
 * Space. A Space shows what its Property has under these, and under no other key (ADR 0015).
 * `get_record` reads this list and `get_schema` publishes it, so there is one list. A key is
 * marked only once it is one of the Property's well-known keys above.
 */
export const FROM_PROPERTY_KEYS = ["paint", "flooring"] as const satisfies ReadonlyArray<
  keyof typeof DATA_KEYS.property
>;

/**
 * What each status means, for each kind of record that has one, in the order of its table's
 * CHECK list. That list says which statuses there are and not what they mean, and a client's SQL
 * goes by both. A Gone Item's status says so first. Each list is the one in the module of its
 * record, so a status with no meaning here stops the type check.
 */
export const STATUS_MEANINGS = {
  item: {
    active: "The User has it.",
    listed: "The User has it, and it is for sale, as `data.listing` says.",
    sold: "Gone: it was sold. `proceeds_cents` is what it sold for, and `data.sold_to` says who bought it.",
    given: "Gone: it was given away. `data.donated_to` says who it went to.",
    lost: "Gone: it was lost. `proceeds_cents` is what an insurance claim paid, and is null until one pays. One that turns up goes back to active.",
    stolen:
      "Gone: it was stolen. `proceeds_cents` is what an insurance claim paid, and is null until one pays.",
    destroyed:
      "Gone: it was destroyed. `proceeds_cents` is what an insurance claim paid, and is null until one pays.",
  },
  project: {
    open: "Still being planned or worked on.",
    done: "Finished. `end_on` says when.",
    dropped: "Given up. `end_on` says when, and its Quotes stay for next time.",
  },
  document: {
    pending: "Attached to no record yet.",
    needs_review: "Not in use yet. Nothing sets it.",
    filed: "Attached to one record or more.",
    ignored: "Not in use yet. Nothing sets it.",
  },
} satisfies {
  readonly item: Readonly<Record<ItemStatus, string>>;
  readonly project: Readonly<Record<ProjectStatus, string>>;
  readonly document: Readonly<Record<DocumentStatus, string>>;
};

// A row of sqlite_master: a table or view, and the statement that created it.
interface Definition {
  readonly type: "table" | "view";
  readonly name: string;
  readonly sql: string;
}

interface CategoryRow {
  readonly id: string;
  readonly name: string;
  readonly parent_id: string | null;
  readonly data: string;
}

interface Category {
  readonly id: string;
  readonly name: string;
  readonly expects: ReadonlyArray<string>;
  readonly children: ReadonlyArray<Category>;
}

// The `data` keys a Category says its Items should have. Nothing checks what is stored under
// `expects`, so anything but a list of names counts as none.
const decodeExpectations = Schema.decodeUnknownOption(
  Schema.Struct({ expects: Schema.Array(Schema.String) }),
);
const expectsOf = (data: unknown) =>
  Option.match(decodeExpectations(data), { onNone: () => [], onSome: ({ expects }) => expects });

// Nests each Category under its parent. Nothing in the schema stops parents from forming a
// loop, and a Category in one hangs under no top-level Category. So whatever the walk down
// from the top has not placed starts a branch of its own, and every Category comes out once.
const categoryTree = (rows: ReadonlyArray<CategoryRow>): ReadonlyArray<Category> => {
  const placed = new Set<string>();
  const branch = (row: CategoryRow): Category => {
    placed.add(row.id);
    return {
      id: row.id,
      name: row.name,
      expects: expectsOf(formatRow(row).data),
      children: rows
        .filter((child) => child.parent_id === row.id && !placed.has(child.id))
        .map(branch),
    };
  };
  const tree = rows.filter((row) => row.parent_id === null).map(branch);
  for (const row of rows) if (!placed.has(row.id)) tree.push(branch(row));
  return tree;
};

export const getSchema = defineTool({
  name: "get_schema",
  description:
    "Returns how Attic stores its records: the definition of every table and view, the conventions the data follows, the Category tree with the `data` keys each Category expects, the well-known `data` keys for each kind of record, what each status of an Item, a Project, and a Document means, the keys of a Property's `data` that a Space shows as `from_property`, and a warning about comparing Partial dates. An Item is expected to have the keys of every Category it sits under, parents included. Call it before writing SQL or saving records. It takes no input.",
  input: NoInput,
  annotations: { readOnlyHint: true },
  run: () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // D1 and Alchemy keep tables of their own in the same database. Theirs start with an
      // underscore and SQLite's start with sqlite_. None of Attic's do.
      const definitions = yield* sql<Definition>`
        SELECT type, name, sql FROM sqlite_master
         WHERE type IN ('table', 'view') AND name NOT GLOB '_*' AND name NOT GLOB 'sqlite_*'
         ORDER BY rowid`;
      const defined = (type: Definition["type"]) =>
        definitions
          .filter((each) => each.type === type)
          .map((each) => ({ name: each.name, sql: each.sql }));

      const categories = yield* sql<CategoryRow>`
        SELECT id, name, parent_id, data FROM categories ORDER BY name COLLATE NOCASE, id`;

      return {
        conventions: CONVENTIONS,
        vehicles:
          "Use search with family_member for an owner's Belongings. Pass the Item id as vehicle to get_vehicle for specifications and current Parts, or use section documents for attachments to the Item and its Work. A link alone does not prove purchase. Use section history with service tire-rotation for whole visits that included a rotation. Follow next_offset for older Work. Omit service for all Work and full Costs. Use log_work for shared expenses. " +
          "Reference and history show mileage.last across all Work. For miles since installation, pass its Work id as since_work in history. Report distance_miles through the date shown. Keep today's dashboard reading in conversation only. " +
          "Use section advice with service tire-rotation for rotation recommendations and terms from the current installation. Omit service to include prose recommendations. A relative threshold_miles uses only that Work's reliable mileage. Reference shows source_work_id on sourced Parts and registration_expires_work_id for a sourced renewal. " +
          "Use section paperwork for plate and title history. Reference and due use only the current registration. Use due for explicit next_due hints from open or uncertain recommendations. Keep mileage conditions with the hint. Never predict a date from miles. " +
          "On an Item, get_record lists vehicle_fact_sources (id, fact, work_id). Each row links item_id to the Work that established part:<slug> or registration_expires. The matching snapshot is in work.data.vehicle_service.services[].installed_part (slug plus the Part fields) or work.data.vehicle_service.registration_expires. No row means the source is unverified. Never infer it from a matching purchase.",
        vehicle_costs: {
          description:
            "For query, count each Work id once across vehicles, even with several services or Receipts. Never sum distinct amounts or add Item Prices. Replace id1 and id2 with Item ids.",
          sql: `SELECT sum(cost_cents) AS known_cost_cents, count(*) - count(cost_cents) AS unknown_costs
                  FROM work WHERE id IN (SELECT work_id FROM work_items WHERE item_id IN ('id1', 'id2'))
                     OR schedule_id IN (SELECT id FROM maintenance_schedules WHERE item_id IN ('id1', 'id2'))`,
        },
        dining:
          "Only dining_visits record meals. Use dining_visits.date for when the meal happened, even if logged later. dining_visits.notes is plain text, including who wanted to try what next time and why. dining_visit_attendees records attendance only. Each dining_orders row is one serving at that Visit, with the name, description and modifications from that meal. Join dining_order_members for who ordered it (several for a shared plate), dining_order_tasters for who only tried it. Count shared Orders once by dining_orders.id. Only family_members.is_user = 1 means the User. " +
          "In dining_reviews, family_member_id identifies the reviewer. Join by order_id for a serving, including a taste, or by visit_id for an explicit overall opinion. Each Family member has at most one Review per Order or Visit. Read rating (1 through 5 with at most one decimal place), observations (their own words) and repeat (yes, no or maybe to ordering again or returning) independently. NULL means unstated. Keep stated tastes in family_members.data.dining separate from Reviews.",
        dining_comparison: {
          description:
            "Dishes both people rated at least 4 out of 5, counting each qualifying Order once. Replace id1 and id2 with their Family member ids.",
          sql: `SELECT o.dish_id, d.name, count(DISTINCT o.id) AS plates
                  FROM dining_orders o JOIN dishes d ON d.id = o.dish_id
                  JOIN dining_reviews r ON r.order_id = o.id
                 WHERE r.family_member_id IN ('id1', 'id2') AND r.rating >= 4
                 GROUP BY o.dish_id HAVING count(DISTINCT r.family_member_id) = 2`,
        },
        dining_documents:
          "Join document_links.document_id to documents.id. entity_type and entity_id identify the target: 'order' for a plate or menu photo at that meal, 'dish' for a menu entry without an Order, 'visit' for a meal photo or Receipt. One menu page can link to several Orders. Dining alone uses no Property or Vendor.",
        family_links:
          "item_owners links an Item to the Family members who own it. space_family_members links a Space to those who use it. Neither implies the other. An empty set means no one was recorded. To count a shared Item and its Price once, filter inventory with WHERE id IN (SELECT item_id FROM item_owners WHERE family_member_id IN ('id1', 'id2')).",
        partial_dates: PARTIAL_DATES,
        tables: defined("table"),
        views: defined("view"),
        categories: categoryTree(categories),
        data_keys: DATA_KEYS,
        status_meanings: STATUS_MEANINGS,
        from_property_keys: FROM_PROPERTY_KEYS,
      };
    }),
});
