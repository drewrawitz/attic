import { jsonObject } from "./sql.ts";

/**
 * The types of record a tool writes, named the same way as in get_record, even for types it
 * does not take. A type comes after the types it points at, so rows can go in in this order
 * and come out in the other.
 */
export const RECORD_TYPES = [
  "property",
  "family_member",
  "space",
  "vendor",
  "category",
  "item",
  "project",
  "quote",
  "work",
  "vehicle_fact_source",
  "note",
  "restaurant",
  "dish",
  "visit",
  "order",
  "review",
  "document",
] as const;

export type RecordType = (typeof RECORD_TYPES)[number];

/**
 * A type as the glossary writes it: Item, Family member. A Schedule is a type no tool writes yet, and
 * an error can name one all the same.
 */
export const term = (type: RecordType | "schedule") =>
  `${type.charAt(0).toUpperCase()}${type.slice(1).replaceAll("_", " ")}`;

/** A set of other records that a record is linked to, kept in a table of its own. */
export interface LinkSet {
  /** What the set is called in a snapshot, such as `extra_categories`. */
  readonly name: string;
  readonly table: string;
  /** The column that holds the id of the record the set belongs to. */
  readonly from: string;
  /** The column that holds the id of each record it is linked to. */
  readonly to: string;
  /** The types of the records it is linked to. Most sets are linked to records of one. */
  readonly of: ReadonlyArray<RecordType>;
  /**
   * The column that holds the type of each record it is linked to, in a set that is linked to
   * records of several types: a Document is attached to Items, Work, Spaces, and more. A set
   * of one type has none. No foreign key holds a link of such a set to its record.
   */
  readonly typeColumn?: string;
  /**
   * The pointer column of the row whose record is never in the set as well: an Item's primary
   * Category is never one of its extra ones. A set without one can hold the record its row
   * points at: a Document can name a Vendor and be attached to it too.
   */
  readonly besides?: string;
}

/**
 * What else a row of a link set has to hold to be a link to a record of this type, as the end
 * of a WHERE on the set's table: that type in its type column, in a set that has one.
 */
export const andLinkedType = (set: LinkSet, type: RecordType) =>
  set.typeColumn === undefined ? "" : ` AND ${set.typeColumn} = '${type}'`;

/**
 * How a record is named when no column of its row names it: by the records it points at in
 * these pointer columns, in this order, with this text between their names. A Quote is named
 * by its Vendor and its Project, as in "Brightside Electric for Outdoor lighting".
 */
export interface NamedByOthers {
  readonly columns: ReadonlyArray<string>;
  readonly between: string;
}

/**
 * How a record is attached to one of several types: the column with that record's type, the
 * column with its id, and the types it can be. No foreign key holds the two columns. A type no
 * tool writes yet is left out until it is here.
 */
export interface AttachedBy {
  readonly typeColumn: string;
  readonly idColumn: string;
  readonly of: ReadonlyArray<RecordType>;
  /**
   * The pointer column in which it follows the record it is attached to, where that record
   * has the column too: a Note is at the Property of the record it is on. Nothing in the
   * database holds the two together. A save that moves the record moves what is attached
   * to it, in the same Change.
   */
  readonly follows?: string;
}

/** What a record of one type is. */
export interface RecordShape {
  readonly table: string;
  /**
   * Every column of the row that can be written, the id first. A generated column is not one:
   * it follows from `data`.
   */
  readonly columns: ReadonlyArray<string>;
  readonly links: ReadonlyArray<LinkSet>;
  /**
   * What a reply and an error name the record by. For most types it is a column of the row:
   * its name, the title of Work, the body of a Note. A Quote has no such column, and is named
   * by the records it points at. `recordName` reads either.
   */
  readonly namedBy: string | NamedByOthers;
  /**
   * The most of that name a reply shows, where it can run long. A Note has no name, and a
   * reply names it by its body, and by only the start of a long one.
   */
  readonly longestName?: number;
  /**
   * The columns of its row that hold the id of another record, each with the type of record
   * that is. A column for a type no tool writes yet is left out until that type is here. A
   * record points at others by its link sets too, and by what it is attached to.
   */
  readonly pointerColumns: Readonly<Record<string, RecordType>>;
  /** How the record is attached to one of several types. A Note is attached this way. */
  readonly attachedBy?: AttachedBy;
  /**
   * Each set of columns no two records can have the same values in: the name of a
   * Property or a Vendor, the Property and the name of a Space, and the Project and the Vendor
   * of a Quote. The database ignores case in a name.
   */
  readonly unique?: ReadonlyArray<ReadonlyArray<string>>;
  /**
   * What those columns hold, in a word, when it is not the record's name: a Document's file.
   * Two Documents can have one title, so an error that says one would have the other's name
   * would be wrong.
   */
  readonly uniqueHolds?: "file" | "name and address" | "reviewer and target" | "item and fact";
  /** A separate UNIQUE column that only one row may set. Other rows leave it null. */
  readonly uniqueFlag?: string;
}

const familyLink = (name: string, table: string, from: string): LinkSet => ({
  name,
  table,
  from,
  to: "family_member_id",
  of: ["family_member"],
});

/**
 * The one place that says what a record of each type is: its table, its columns, its link
 * sets, and what it points at. A Change's snapshots are built from it, and `undo` goes by it to
 * make a record what a snapshot says it was. A tool that writes a type adds it here first.
 */
export const SHAPES = {
  property: {
    table: "properties",
    columns: [
      "id",
      "name",
      "tenure",
      "address",
      "start_on",
      "end_on",
      "data",
      "created_at",
      "updated_at",
    ],
    links: [],
    namedBy: "name",
    pointerColumns: {},
    unique: [["name"]],
  },
  family_member: {
    table: "family_members",
    columns: ["id", "name", "aliases", "is_user", "data", "created_at", "updated_at"],
    links: [],
    namedBy: "name",
    pointerColumns: {},
    unique: [["name"]],
    uniqueFlag: "is_user",
  },
  space: {
    table: "spaces",
    columns: ["id", "property_id", "name", "data"],
    links: [familyLink("family_members", "space_family_members", "space_id")],
    namedBy: "name",
    pointerColumns: { property_id: "property" },
    unique: [["property_id", "name"]],
  },
  vendor: {
    table: "vendors",
    columns: ["id", "name", "role", "data", "created_at", "updated_at"],
    links: [],
    namedBy: "name",
    pointerColumns: {},
    unique: [["name"]],
  },
  category: {
    table: "categories",
    columns: ["id", "name", "parent_id", "data"],
    links: [],
    namedBy: "name",
    pointerColumns: { parent_id: "category" },
  },
  item: {
    table: "items",
    columns: [
      "id",
      "property_id",
      "space_id",
      "scope",
      "category_id",
      "name",
      "acquired_on",
      "price_cents",
      "vendor_id",
      "status",
      "status_on",
      "proceeds_cents",
      "data",
      "created_at",
      "updated_at",
    ],
    links: [
      {
        name: "extra_categories",
        table: "item_categories",
        from: "item_id",
        to: "category_id",
        of: ["category"],
        besides: "category_id",
      },
      familyLink("owners", "item_owners", "item_id"),
    ],
    namedBy: "name",
    pointerColumns: {
      property_id: "property",
      space_id: "space",
      category_id: "category",
      vendor_id: "vendor",
    },
  },
  project: {
    table: "property_projects",
    columns: [
      "id",
      "property_id",
      "title",
      "status",
      "start_on",
      "end_on",
      "data",
      "created_at",
      "updated_at",
    ],
    // The Spaces it covers.
    links: [
      {
        name: "spaces",
        table: "property_project_spaces",
        from: "project_id",
        to: "space_id",
        of: ["space"],
      },
    ],
    namedBy: "title",
    pointerColumns: { property_id: "property" },
  },
  quote: {
    table: "project_quotes",
    columns: [
      "id",
      "project_id",
      "vendor_id",
      "amount_cents",
      "quoted_on",
      "data",
      "created_at",
      "updated_at",
    ],
    links: [],
    // What one Vendor said a Project would cost, so the two of them are what it is called.
    namedBy: { columns: ["vendor_id", "project_id"], between: " for " },
    pointerColumns: { project_id: "project", vendor_id: "vendor" },
    // A Project has one Quote from each Vendor.
    unique: [["project_id", "vendor_id"]],
  },
  work: {
    table: "work",
    columns: [
      "id",
      "property_id",
      "project_id",
      "kind",
      "title",
      "description",
      "date",
      "cost_cents",
      "diy",
      "vendor_id",
      "schedule_id",
      "data",
      "created_at",
      "updated_at",
    ],
    // The Items it was done to, and the Spaces it was done in.
    links: [
      { name: "items", table: "work_items", from: "work_id", to: "item_id", of: ["item"] },
      { name: "spaces", table: "work_spaces", from: "work_id", to: "space_id", of: ["space"] },
    ],
    namedBy: "title",
    // Its Schedule is a type no tool writes yet.
    pointerColumns: { property_id: "property", project_id: "project", vendor_id: "vendor" },
  },
  vehicle_fact_source: {
    table: "vehicle_fact_sources",
    columns: ["id", "item_id", "work_id", "fact", "data", "created_at", "updated_at"],
    links: [],
    namedBy: "fact",
    pointerColumns: { item_id: "item", work_id: "work" },
    unique: [["item_id", "fact"]],
    uniqueHolds: "item and fact",
  },
  note: {
    table: "notes",
    columns: ["id", "property_id", "entity_type", "entity_id", "body", "data", "created_at"],
    links: [],
    namedBy: "body",
    longestName: 80,
    pointerColumns: { property_id: "property" },
    attachedBy: {
      typeColumn: "entity_type",
      idColumn: "entity_id",
      of: ["space", "vendor", "item", "project", "work"],
      // A Vendor is at no Property, and neither is a Note on one.
      follows: "property_id",
    },
  },
  restaurant: {
    table: "restaurants",
    columns: ["id", "name", "address", "data", "created_at", "updated_at"],
    links: [],
    namedBy: "name",
    pointerColumns: {},
    unique: [["name", "address"]],
    uniqueHolds: "name and address",
  },
  dish: {
    table: "dishes",
    columns: ["id", "restaurant_id", "name", "description", "data", "created_at", "updated_at"],
    links: [],
    namedBy: "name",
    pointerColumns: { restaurant_id: "restaurant" },
    unique: [["restaurant_id", "name"]],
  },
  visit: {
    table: "dining_visits",
    columns: ["id", "restaurant_id", "date", "kind", "notes", "data", "created_at", "updated_at"],
    links: [familyLink("attendees", "dining_visit_attendees", "visit_id")],
    namedBy: "date",
    pointerColumns: { restaurant_id: "restaurant" },
  },
  order: {
    table: "dining_orders",
    columns: [
      "id",
      "visit_id",
      "dish_id",
      "name",
      "description",
      "modifications",
      "data",
      "created_at",
      "updated_at",
    ],
    links: [
      familyLink("ordered_by", "dining_order_members", "order_id"),
      familyLink("tasted_by", "dining_order_tasters", "order_id"),
    ],
    // The Dish identifies the Order even when its historical menu name is unknown.
    namedBy: { columns: ["dish_id"], between: "" },
    pointerColumns: { visit_id: "visit", dish_id: "dish" },
  },
  review: {
    table: "dining_reviews",
    columns: [
      "id",
      "family_member_id",
      "order_id",
      "visit_id",
      "rating",
      "observations",
      "repeat",
      "data",
      "created_at",
      "updated_at",
    ],
    links: [],
    namedBy: { columns: ["family_member_id"], between: "" },
    pointerColumns: { family_member_id: "family_member", order_id: "order", visit_id: "visit" },
    unique: [
      ["order_id", "family_member_id"],
      ["visit_id", "family_member_id"],
    ],
    uniqueHolds: "reviewer and target",
  },
  document: {
    table: "documents",
    columns: [
      "id",
      "property_id",
      "status",
      "kind",
      "title",
      "doc_date",
      "total_cents",
      "vendor_id",
      "source",
      "r2_key",
      "mime_type",
      "size_bytes",
      "sha256",
      "text",
      "data",
      "received_at",
      "updated_at",
    ],
    // The records it is about, which can be of several types. With the 17 columns this makes a
    // snapshot of 18 fields, more than one call to json_object takes on D1. `jsonObject` adds
    // the rest with json_set.
    links: [
      {
        name: "attached_to",
        table: "document_links",
        from: "document_id",
        to: "entity_id",
        typeColumn: "entity_type",
        of: ["property", "space", "vendor", "item", "project", "work", "dish", "order", "visit"],
      },
    ],
    namedBy: "title",
    pointerColumns: { property_id: "property", vendor_id: "vendor" },
    // The same file is never stored twice.
    unique: [["sha256"]],
    uniqueHolds: "file",
  },
} as const satisfies Readonly<Record<RecordType, RecordShape>>;

/** Each type with what a record of it is, a type after the types it points at. */
export const EACH_TYPE = RECORD_TYPES.map((type): readonly [RecordType, RecordShape] => [
  type,
  SHAPES[type],
]);

// What every way of pointing has.
interface Pointing {
  /** The type that points, and what a record of it is. */
  readonly type: RecordType;
  readonly shape: RecordShape;
  /** The type it points at. */
  readonly targetType: RecordType;
}

/**
 * One way a record of one type points at a record of another: by a column of its row, by a
 * link set, or by being attached to it, which is by its type and its id.
 */
export type WayOfPointing = Pointing &
  (
    | { readonly by: "column"; readonly column: string }
    | { readonly by: "set"; readonly set: LinkSet }
    | { readonly by: "attachment"; readonly attachedBy: AttachedBy }
  );

/** Every way of pointing there is, with the ways of a type after those of the types before it. */
export const WAYS_OF_POINTING: ReadonlyArray<WayOfPointing> = EACH_TYPE.flatMap(([type, shape]) => {
  const { pointerColumns, links, attachedBy } = shape;
  return [
    ...Object.entries(pointerColumns).map(([column, targetType]): WayOfPointing => ({
      type,
      shape,
      targetType,
      by: "column",
      column,
    })),
    // A record that has a set of several types points by it at one of each.
    ...links.flatMap((set) =>
      set.of.map((targetType): WayOfPointing => ({ type, shape, targetType, by: "set", set })),
    ),
    // A record that is attached by type and id points at one of each type it can be on.
    ...(attachedBy === undefined
      ? []
      : attachedBy.of.map((targetType): WayOfPointing => ({
          type,
          shape,
          targetType,
          by: "attachment",
          attachedBy,
        }))),
  ];
});

/**
 * Where a statement finds the records that point one way, and what each points at: what it
 * selects FROM, the SQL of the id that is pointed at, and what else has to hold where not
 * everything it selects from points this way.
 */
export interface PointerSource {
  readonly from: string;
  readonly target: string;
  readonly onlyIf?: string;
}

/** The rows there are now that point one way, each read as `record`. */
export const pointingRows = (way: WayOfPointing): PointerSource => {
  const rows = `${way.shape.table} AS record`;
  switch (way.by) {
    case "column":
      return { from: rows, target: `record.${way.column}` };
    case "set": {
      const { table, from, to, typeColumn } = way.set;
      return {
        from: `${rows} JOIN ${table} AS link ON link.${from} = record.id`,
        target: `link.${to}`,
        ...(typeColumn === undefined ? {} : { onlyIf: `link.${typeColumn} = '${way.targetType}'` }),
      };
    }
    case "attachment": {
      const { typeColumn, idColumn } = way.attachedBy;
      return {
        from: rows,
        target: `record.${idColumn}`,
        onlyIf: `record.${typeColumn} = '${way.targetType}'`,
      };
    }
  }
};

// The column a record of a type is named by, for a type that has one. A record that is named by
// the records it points at points at ones with a column of their own, so a name is never more
// than one step away.
const nameColumn = (type: RecordType) => {
  const { table, namedBy }: RecordShape = SHAPES[type];
  if (typeof namedBy !== "string") {
    throw new Error(`${table} has no column to be named by, so nothing is named by a row of it.`);
  }
  return namedBy;
};

/**
 * The SQL of the name the record of a type with an id has in its table now, or null when it is
 * not there. `id` is the SQL of the id.
 */
export const nameInTable = (type: RecordType, id: string) =>
  `(SELECT pointed_at.${nameColumn(type)} FROM ${SHAPES[type].table} AS pointed_at
     WHERE pointed_at.id = ${id})`;

/**
 * The SQL of what a record is named by. `read` gives the SQL of one column of the record, so
 * a name is read the same way from a row and from a snapshot of one. A record that is named by
 * the records it points at is named by what `nameOfOther` gives for each of them: the name it
 * has in its table now, unless the caller knows of another place to ask first. One that has no
 * name to give, because it is not there, stands in the name as the id the record had for it.
 */
export const recordName = (
  { table, namedBy, pointerColumns }: RecordShape,
  read: (column: string) => string,
  nameOfOther: (type: RecordType, id: string) => string = nameInTable,
): string => {
  if (typeof namedBy === "string") return read(namedBy);
  return namedBy.columns
    .map((column) => {
      const type = pointerColumns[column];
      if (type === undefined) {
        throw new Error(`${table} has no pointer column named ${column} to be named by.`);
      }
      const pointer = read(column);
      return `coalesce(${nameOfOther(type, pointer)}, ${pointer})`;
    })
    .join(` || '${namedBy.between}' || `);
};

/** The SQL of what a row there is now is named by, read under this alias. */
export const nameOfRow = (shape: RecordShape, alias: string) =>
  recordName(shape, (column) => `${alias}.${column}`);

/**
 * The same name in code, for a save that has the names of the records it points at: those
 * names, joined the way `namedBy` says. `names` has each one under the pointer column it goes
 * with.
 */
export const joinedName = <Column extends string>(
  { columns, between }: { readonly columns: ReadonlyArray<Column>; readonly between: string },
  names: Readonly<Record<Column, string>>,
) => columns.map((column) => names[column]).join(between);

/**
 * What a reply names a record by, given the text its type is named by: the text, or the start
 * of one that is longer than a name of that type gets.
 */
export const listedName = (type: RecordType, text: string) => {
  const { longestName }: RecordShape = SHAPES[type];
  return longestName === undefined || text.length <= longestName
    ? text
    : `${text.slice(0, longestName)}…`;
};

/** A record as a reply lists it and an error names it: by its type, its id, and its name. */
export interface Listed {
  readonly type: RecordType;
  readonly id: string;
  /**
   * Its name, or what stands for one: the title of Work, the body of a Note, the Vendor and
   * the Project of a Quote.
   */
  readonly name: string;
}

/** A record as a reply lists it: under the start of a name that runs long. */
export const asListed = <Row extends Listed>(record: Row): Row => ({
  ...record,
  name: listedName(record.type, record.name),
});

/** A record by its type and its id together, which no two records share. */
export const recordKey = ({ type, id }: Pick<Listed, "type" | "id">) => `${type} ${id}`;

/** Each of these records once, where one comes several times: the first of it, in its place. */
export const distinctRecords = <Row extends Pick<Listed, "type" | "id">>(
  records: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  const seen = new Set<string>();
  return records.filter((record) => {
    const key = recordKey(record);
    return !seen.has(key) && seen.add(key) !== undefined;
  });
};

/** A record as an error names it. */
export const named = ({ type, id, name }: Listed) => `${term(type)} "${name}" (${id})`;

// The most records an error names in one list. It counts the rest.
const MOST_NAMED = 5;

/** The first few of a list of records as an error names them, and a count of the rest. */
export const someOf = (records: ReadonlyArray<Listed>) => {
  const some = records.slice(0, MOST_NAMED).map((each) => `the ${named(each)}`);
  const more = records.length > MOST_NAMED ? `, and ${records.length - MOST_NAMED} more` : "";
  return `${some.join(", ")}${more}`;
};

/**
 * Every type a record of this shape can point at, whichever way it does: by a column of its
 * row, by a link set, or by what it is attached to.
 */
export const typesPointedAt = ({ pointerColumns, links, attachedBy }: RecordShape) => [
  ...new Set([
    ...Object.values(pointerColumns),
    ...links.flatMap((set) => set.of),
    ...(attachedBy?.of ?? []),
  ]),
];

// The records in one link set, as a JSON list in a fixed order: their ids, or in a set of
// several types, each as its type and its id. The list is read as JSON again on its way out,
// because a JSON value that passes through a subquery comes out as plain text.
const linked = ({ table, from, to, typeColumn }: LinkSet) =>
  typeColumn === undefined
    ? `json((SELECT json_group_array(${to})
               FROM (SELECT ${to} FROM ${table} WHERE ${from} = record.id ORDER BY ${to})))`
    : `json((SELECT json_group_array(json_object('type', ${typeColumn}, 'id', ${to}))
               FROM (SELECT ${typeColumn}, ${to} FROM ${table} WHERE ${from} = record.id
                      ORDER BY ${typeColumn}, ${to})))`;

/**
 * The SQL of a snapshot: the whole record as one JSON object, with every column of its row
 * that can be written, `data` as an object, and each link set as a list of ids, or of
 * `{ type, id }` in a set of several types. It reads the row a statement names `record`.
 */
export const snapshot = ({ columns, links }: RecordShape) =>
  jsonObject([
    ...columns.map(
      (column) =>
        [
          column,
          column === "data" || column === "aliases" ? `json(record.${column})` : `record.${column}`,
        ] as const,
    ),
    ...links.map((link) => [link.name, linked(link)] as const),
  ]);
