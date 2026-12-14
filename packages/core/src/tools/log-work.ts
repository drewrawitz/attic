import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { partialDate } from "../dates.ts";
import { amount, inCents } from "../money.ts";
import { noteOn, notesMovedTo } from "../note.ts";
import { isObject, storedObject } from "../output.ts";
import { projectAmong, projectsById, type Project } from "../project.ts";
import { orAtNoProperty, propertyForOnce } from "../property.ts";
import {
  dataPatch,
  definedColumns,
  entriesOf,
  insertRow,
  listOf,
  MOST_IN_ONE_CALL,
  nameText,
  noteText,
  planEvery,
  refuseGivenAndCleared,
  replaceLinks,
  updateRow,
  valueOrCleared,
} from "../save.ts";
import { defineSave } from "../save-tool.ts";
import { spaceOrNewOnce } from "../space.ts";
import { noRecord, optional, ToolError } from "../tool.ts";
import { vendorOrNewOnce } from "../vendor.ts";
import { Ids } from "../write.ts";

// What a call's list is called, and what its entries are.
const LIST_WORDS = { field: "work", singular: "piece of Work", plural: "pieces of Work" };

const NO_KIND_OR_TITLE = "Give a kind and a title to log Work, or the id of the Work to update.";

const DESCRIPTION = `Logs Work, or updates Work that is logged: something already done to a Property or to Items, such as a repair, maintenance, an improvement, or an inspection. Give one piece of Work's fields, or \`work\` for a list of up to ${MOST_IN_ONE_CALL}.

Work is always finished. Anything that is planned, or still in progress, is not Work yet. It belongs to a Project, and is logged here once it is done.

Use log_vehicle_service for a shop visit for one vehicle and for corrections to it. It reserves data.vehicle_service. Use log_work for shared expenses.

With an id, the Work with that id is updated. Without one, new Work is logged, which needs a kind and a title. Two pieces of Work can have the same title, so a title never says which one a save is about: find the Work with search first, and update it by its id. A field that is left out, or sent as null, stays as it is. To empty a field, name it in \`clear\`.

\`kind\` is repair, maintenance, improvement, inspection, or other. It matters at a Property the User owns, where an improvement generally adds to the cost basis and a repair does not.

\`date\` is when the Work was done or finished, and may be a Partial date such as 2023. Work with no date given has none: it is not taken to be today.

\`cost\` is everything paid for the Work, materials included, in dollars. It is never added to an Item's price. The two answer different questions, so a thing that is recorded as an Item with a price is still counted in the cost of the Work that fitted it. Money inside \`data\` is not converted. It is stored as written: integer cents under a key ending in _cents.

\`diy\` is true for Work the User did themselves. It is stored as 1 or 0, which is how a record shows it. \`vendor\` is who did the Work, by name, matched whatever its case. On DIY Work the Vendor is where the materials came from. One that is not there yet is created, and the reply lists it, so check the reply for a Vendor you did not mean to make.

Work needs a Property or at least one Item. With no \`property\`, new Work is at the one Current property. When there is not exactly one, Work that names Items and no Spaces is saved at no Property, and any other Work is refused with the Properties to choose from. Work on an Item that was done away from every Property, such as a bike serviced at a shop, has \`property\` named in \`clear\`.

\`item_ids\` are the ids of the Items the Work was done to, and \`spaces\` are the names of the Spaces it was done in. Each list replaces the whole set, and an empty list empties it. An Item that is not there is an error. A Space is one at the Work's Property, matched whatever its case, and one that is not there yet is created, and listed in the reply. So Work at no Property takes no Spaces. Work that moves to another Property loses its Spaces, unless the same save gives it some there, and its Notes move with it. Work that was logged against a Schedule on a Property stays at its Property. So does Work that is in a Project, unless the same save takes it out of the Project, or puts it in a Project at the Property it moves to.

\`project\` is the id of the Project the Work is part of, as search or get_record gives it. It is a Project at the Work's Property, and one that is at another Property is refused. The Project's record then lists the Work, and counts its cost in \`total_cost\`. To take Work out of its Project, name \`project\` in \`clear\`.

Replacing an Item is three writes. Say the dishwasher was replaced by one that cost 900 dollars, with 200 more to fit it. Delete the old Item with delete_record. Save the new Item with save_item, with its \`price\` of 900. Then log the Work here as an improvement, with the whole \`cost\` of 1,100 and the new Item in \`item_ids\`.

Repainting is Work that names the Space. Put the color that was there before in \`data.replaced\`, and then save the new color on the Space with save_space, which is where a Space's paint is kept.

\`data\` is a merge patch, so a save adds to what is there.

A list is checked whole before anything is written. If any entry is refused, nothing is saved, and the error says which entries and why. The whole list is one Change.

What comes back is the id of the Change that recorded the save, and every record it created or updated: the Work, any Space or Vendor made on first use, and the Notes. A save of one piece of Work also returns the whole of it as get_record returns it.`;

const KINDS = ["repair", "maintenance", "improvement", "inspection", "other"] as const;

// The fields a save can empty. Work always has a kind and a title, and is DIY or is not. Its
// Items and its Spaces are sets, and a set is emptied with an empty list.
const CLEARABLE = ["property", "project", "description", "date", "cost", "vendor"] as const;

// The fields shared with a vehicle service. Only log_work takes a choice of links or Property.
export const WORK_FIELDS = {
  id: optional(
    Schema.String.annotate({
      description:
        "The id of the Work to update, as search or get_record gives it. Leave it out to log new Work.",
    }),
  ),
  kind: optional(
    Schema.Literals(KINDS).annotate({
      description:
        "What kind of Work it was. At a Property the User owns, an improvement generally adds to the cost basis and a repair does not. New Work needs one.",
    }),
  ),
  title: optional(
    nameText(
      "What was done, in a few words, such as Replaced the kitchen faucet cartridge. New Work needs one. Two pieces of Work can have the same title.",
    ),
  ),
  description: optional(
    Schema.String.annotate({
      description:
        "What was done, at more length: what was wrong, what was replaced, and what to know next time.",
    }),
  ),
  date: optional(
    partialDate(
      "When it was done, or finished. Work with none given has no date, and not today's.",
    ),
  ),
  cost: optional(
    amount(
      "Everything paid for the Work, materials included. It is never added to an Item's price.",
    ),
  ),
  diy: optional(
    Schema.Boolean.annotate({
      description:
        "true for Work the User did themselves, and false for Work someone else did. New Work is not DIY unless it says so.",
    }),
  ),
  vendor: optional(
    nameText(
      "The Vendor who did the Work, by name, such as Pipewise Plumbing. On DIY Work, the Vendor the materials came from. It is created if it is not there yet.",
    ),
  ),
  note: optional(noteText("A Note to add to the Work. It is a new Note each time.")),
};

const { note: workNote, ...details } = WORK_FIELDS;
const FIELDS = {
  ...details,
  property: optional(
    nameText(
      "The Property the Work was done at, by its id or its name. Left out, new Work is at the one Current property, and Work that is logged already stays where it is.",
    ),
  ),
  project: optional(
    Schema.String.annotate({
      description:
        "The id of the Project the Work is part of, as search or get_record gives it. It is a Project at the Work's Property.",
    }),
  ),
  item_ids: optional(
    Schema.Array(Schema.String).annotate({
      description:
        "The ids of the Items the Work was done to, as search or get_record gives them. The list replaces the whole set, and an empty list removes them all.",
    }),
  ),
  spaces: optional(
    Schema.Array(nameText("The name of one Space, such as Kitchen.")).annotate({
      description:
        "The Spaces the Work was done in, by name. Each is a Space at the Work's Property, and is created there if it is not there yet. The list replaces the whole set, and an empty list removes them all.",
    }),
  ),
  data: optional(dataPatch("Facts about the Work, such as permit, payments, and replaced.")),
  note: workNote,
  clear: optional(
    Schema.Array(Schema.Literals(CLEARABLE)).annotate({
      description:
        "Fields to empty. A field cannot be given a value and cleared in the same call. Clearing property puts Work on Items at no Property, and so in no Space. Clearing project takes the Work out of its Project. Work always has a kind and a title, and is DIY or is not, so those cannot be cleared. item_ids and spaces are emptied with an empty list.",
    }),
  ),
};

const Entry = Schema.Struct(FIELDS);
type Entry = typeof Entry.Type;

// A piece of Work a save gives the id of, as it is now.
interface Existing {
  readonly id: string;
  readonly title: string;
  readonly kind: (typeof KINDS)[number];
  readonly date: string | null;
  readonly data: string;
  readonly source_fact: string | null;
  readonly schedule_id: string | null;
  readonly has_spaces: number;
  readonly property_id: string | null;
  /** How many Items it names. */
  readonly item_count: number;
  readonly first_item: string | null;
  /** The Project it is in, if it is in one, and that Project's title. */
  readonly project_id: string | null;
  readonly project_title: string | null;
  /** The title of the Schedule it was logged against, when that is a Schedule on a Property. */
  readonly property_schedule: string | null;
  /** The Notes on it, oldest first. */
  readonly notes: ReadonlyArray<{ readonly id: string; readonly body: string }>;
}

// The Work with these ids as it is now, by id. An id that is not there is not among them. A
// call that only logs new Work gives no ids, and reads nothing.
const workNow = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  if (ids.length === 0) return new Map<string, Existing>();
  const sql = yield* SqlClient.SqlClient;
  // The Notes come back as the text of a JSON list.
  const rows = yield* sql<Omit<Existing, "notes"> & { readonly notes: string }>`
    SELECT work.id, work.title, work.kind, work.property_id, work.date, work.data, work.schedule_id,
           (SELECT fact FROM vehicle_fact_sources WHERE work_id = work.id ORDER BY fact LIMIT 1) AS source_fact,
           EXISTS (SELECT 1 FROM work_spaces WHERE work_id = work.id) AS has_spaces,
           (SELECT count(*) FROM work_items WHERE work_id = work.id) AS item_count,
           (SELECT item_id FROM work_items WHERE work_id = work.id LIMIT 1) AS first_item,
           work.project_id,
           (SELECT title FROM property_projects WHERE id = work.project_id) AS project_title,
           (SELECT title FROM maintenance_schedules
             WHERE id = work.schedule_id AND property_id IS NOT NULL) AS property_schedule,
           (SELECT json_group_array(json_object('id', id, 'body', body))
              FROM (SELECT id, body FROM notes
                     WHERE entity_type = 'work' AND entity_id = work.id ORDER BY id)) AS notes
      FROM work
     WHERE work.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  return new Map(
    rows.map((row): [string, Existing] => [row.id, { ...row, notes: JSON.parse(row.notes) }]),
  );
});

// What a call's reads found of the records its entries name by id: the id of each Item that
// is there, and each Project that is.
interface Known {
  readonly itemIds: ReadonlySet<string>;
  readonly projects: ReadonlyMap<string, Project>;
}

// The ids in this list that are an Item's. A call that names no Item reads nothing.
const itemIdsIn = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  if (ids.length === 0) return new Set<string>();
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string }>`
    SELECT id FROM items WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  return new Set(rows.map(({ id }) => id));
});

// What the entries of one call share. Each Property, Space, and Vendor they name is read once,
// however many of them name it. A Space or a Vendor that is new comes with the steps that
// create it for the first entry that names it, and with none after that.
const sharedByEntries = Effect.gen(function* () {
  return {
    sql: yield* SqlClient.SqlClient,
    property: propertyForOnce(),
    space: spaceOrNewOnce(),
    vendor: vendorOrNewOnce(),
  };
});

// The steps that save one piece of Work, with its id. `was` is the Work as it is now, when the
// entry gives the id of one. `known` has the Items and the Projects the call names that are
// there. Nothing is written here, so an entry that is refused leaves nothing behind.
const stepsFor = Effect.fnUntraced(function* (
  entry: Entry,
  was: Existing | undefined,
  known: Known,
  { sql, ...once }: Effect.Success<typeof sharedByEntries>,
) {
  const { id, kind, title, data, note, clear = [] } = entry;
  if (id !== undefined && was === undefined) return yield* noRecord("work", id);
  const called = title ?? was?.title;
  if (called === undefined || (was === undefined && kind === undefined)) {
    return yield* new ToolError({ message: NO_KIND_OR_TITLE });
  }
  // An Item the Work names has to be there.
  const missing = (entry.item_ids ?? []).find((each) => !known.itemIds.has(each));
  if (missing !== undefined) return yield* noRecord("item", missing);
  // And so does the Project it names.
  const givenProject =
    entry.project === undefined ? undefined : yield* projectAmong(entry.project, known.projects);

  yield* refuseGivenAndCleared(entry, clear);
  const wanted = valueOrCleared(clear);

  // Where the Work is after the save. With no Property given, new Work is at the one Current
  // property. When there is not exactly one, Work on Items alone is at no Property. Work in a
  // Space is at that Space's Property, so it has to say which. Work that is there already
  // stays where it is.
  const itemIds = entry.item_ids === undefined ? undefined : [...new Set(entry.item_ids)];
  const onItemsAlone = (itemIds ?? []).length > 0 && (entry.spaces ?? []).length === 0;
  const propertyId = clear.includes("property")
    ? null
    : was !== undefined && entry.property === undefined
      ? was.property_id
      : ((yield* orAtNoProperty(once.property(entry.property), entry.property, onItemsAlone))?.id ??
        null);
  const moved = was !== undefined && propertyId !== was.property_id;
  // A Project is at one Property, and so is a Schedule that is not an Item's. Work that stays
  // in the one, or was logged against the other, is at that Property and does not move. It
  // stays in its Project unless the save takes it out, or names another one.
  const staysInProject =
    was !== undefined &&
    was.project_id !== null &&
    !clear.includes("project") &&
    (givenProject === undefined || givenProject.id === was.project_id);
  if (moved && (staysInProject || was.property_schedule !== null)) {
    const heldThere = staysInProject
      ? `it is in the Project "${was.project_title}", and a Project is at one Property. Leave \`property\` as it is, or name \`project\` in \`clear\` to take the Work out of the Project`
      : `it was logged against "${was.property_schedule}", a Schedule on that Property. Leave \`property\` as it is`;
    return yield* new ToolError({
      message: `"${called}" stays at its Property, because ${heldThere}.`,
    });
  }
  // Work in a Project is at the Project's Property.
  if (givenProject !== undefined && givenProject.property_id !== propertyId) {
    return yield* new ToolError({
      message: `The Project "${givenProject.title}" is at ${givenProject.property}, and "${called}" is not. Work in a Project is at the Project's Property: give \`property\` as ${givenProject.property}, or leave \`project\` out.`,
    });
  }
  // Work needs a Property or at least one Item.
  if (propertyId === null && (itemIds?.length ?? was?.item_count ?? 0) === 0) {
    return yield* new ToolError({
      message: `Work needs a Property or at least one Item, and "${called}" would have neither. Give \`property\`, or the Items it was done to in \`item_ids\`.`,
    });
  }

  // A Space is one at a Property, so the Spaces a save names are ones at the Work's.
  if (propertyId === null && (entry.spaces ?? []).length > 0) {
    return yield* new ToolError({
      message: `A Space is one at a Property, and "${called}" is at none. Give \`property\` as well, or leave \`spaces\` out.`,
    });
  }
  const spaces =
    entry.spaces === undefined || propertyId === null
      ? undefined
      : yield* Effect.forEach(entry.spaces, (name) => once.space(propertyId, name));
  // Work that moves to another Property loses its Spaces, unless the save gives it some there.
  const spaceIds =
    spaces !== undefined ? [...new Set(spaces.map((space) => space.id))] : moved ? [] : undefined;
  const vendor = entry.vendor === undefined ? undefined : yield* once.vendor(entry.vendor);

  const piece = {
    type: "work",
    id: was?.id ?? (yield* (yield* Ids).next),
    name: called,
  } as const;
  const columns = definedColumns({
    property_id: was === undefined || moved ? propertyId : undefined,
    project_id: wanted("project", givenProject?.id),
    kind,
    title,
    description: wanted("description", entry.description),
    date: wanted("date", entry.date),
    cost_cents: wanted("cost", entry.cost === undefined ? undefined : inCents(entry.cost)),
    // It is true or false at the tool, and 1 or 0 in the table.
    diy: entry.diy === undefined ? undefined : Number(entry.diy),
    vendor_id: wanted("vendor", vendor?.id),
  });
  const row =
    was === undefined ? insertRow(sql, piece, columns, data) : updateRow(sql, piece, columns, data);
  // Each list replaces its whole set. One that is left out leaves its set as it is.
  const links = [
    ...(itemIds === undefined ? [] : replaceLinks(sql, row, "items", itemIds)),
    ...(spaceIds === undefined ? [] : replaceLinks(sql, row, "spaces", spaceIds)),
  ];
  // A Note on a record takes that record's Property, so the Notes on Work move with it.
  const carried = moved ? notesMovedTo(sql, was.notes, propertyId) : [];

  return {
    id: piece.id,
    steps: [
      ...(spaces ?? []).flatMap((space) => space.steps),
      ...(vendor?.steps ?? []),
      row,
      ...links,
      ...carried,
      ...(yield* noteOn(note, propertyId, piece)),
    ],
  };
});

// Before this key was reserved it could hold unrelated data, including plain text.
const isRecap = (value: unknown) => isObject(value) && Array.isArray(value.services);

// log_vehicle_service can adopt an old shop visit, but cannot change what it belongs to.
export const vehicleWork = Effect.fnUntraced(function* (vehicle: string, id: string | undefined) {
  const was = id === undefined ? undefined : (yield* workNow([id])).get(id);
  if (id !== undefined && !was) return yield* noRecord("work", id);
  const data = was ? storedObject(was.data) : {};
  if (was) {
    if (was.source_fact !== null) {
      return yield* new ToolError({
        message: `Work ${id} establishes ${was.source_fact}. Undo the Change that set the current fact before replacing its source.`,
      });
    }
    if (Object.hasOwn(data, "vehicle_service") && !isRecap(data.vehicle_service)) {
      return yield* new ToolError({
        message: `Work ${id} already uses data.vehicle_service for another value. Use log_work to correct the Work without replacing that value.`,
      });
    }
    if (
      was.item_count !== 1 ||
      was.first_item !== vehicle ||
      was.property_id !== null ||
      was.project_id !== null ||
      was.has_spaces ||
      was.schedule_id !== null
    ) {
      return yield* new ToolError({
        message: `Work ${id} must be off-site, linked to this vehicle alone, with no Property, Project, Space or Schedule. Check the Work id with get_record. Use log_work for general or shared Work.`,
      });
    }
  }
  const shared = yield* sharedByEntries;
  return {
    was: was && { date: was.date, kind: was.kind, data },
    plan: (entry: Entry) =>
      stepsFor(
        was
          ? entry
          : { ...entry, item_ids: [vehicle], clear: [...(entry.clear ?? []), "property"] },
        was,
        { itemIds: new Set([vehicle]), projects: new Map() },
        shared,
      ),
  };
});

export const logWork = defineSave({
  name: "log_work",
  description: DESCRIPTION,
  input: Schema.Struct({ ...FIELDS, work: optional(listOf(Entry, LIST_WORDS)) }),
  plan: ({ work, ...one }) =>
    Effect.gen(function* () {
      const entries = yield* entriesOf(LIST_WORDS, one, work);
      const shared = yield* sharedByEntries;
      // The reads do not grow with the list: the Work it updates is read in one query, the
      // Items it names in another, and the Projects in a third.
      const existing = yield* workNow(entries.ids);
      const known: Known = {
        itemIds: yield* itemIdsIn(entries.all.flatMap(({ item_ids = [] }) => item_ids)),
        projects: yield* projectsById(
          entries.all.flatMap(({ project }) => (project === undefined ? [] : [project])),
        ),
      };

      // Every entry is checked before anything is written.
      const saves = yield* planEvery(entries, (entry) => {
        const was = entry.id === undefined ? undefined : existing.get(entry.id);
        if (
          was?.source_fact ||
          (was && isRecap(storedObject(was.data).vehicle_service)) ||
          Object.hasOwn(entry.data ?? {}, "vehicle_service")
        ) {
          const which = entry.id === undefined ? "New Work" : `Work ${entry.id}`;
          const why = was?.source_fact
            ? `establishes ${was.source_fact}`
            : "uses reserved data.vehicle_service";
          return Effect.fail(
            new ToolError({
              message: `${which} ${why}. Use log_vehicle_service instead of log_work.`,
            }),
          );
        }
        return stepsFor(entry, was, known, shared);
      });
      return {
        steps: saves.flatMap(({ steps }) => steps),
        show: saves.length === 1 ? { type: "work", id: saves[0]!.id } : undefined,
      };
    }),
});
