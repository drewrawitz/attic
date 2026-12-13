import { Effect, Layer, Schema } from "effect";
import { partialDate } from "../dates.ts";
import {
  ATTACHABLE,
  attachmentsFor,
  documentFrom,
  ENTRY_HEADER,
  keepUploadRequest,
  KINDS,
  MOST_FILE_MEGABYTES,
  uploadPath,
  type ArrivedFile,
} from "../document.ts";
import { amount, inCents } from "../money.ts";
import { orAtNoProperty, propertyForOnce } from "../property.ts";
import {
  entriesOf,
  listOf,
  MOST_IN_ONE_CALL,
  nameKey,
  nameText,
  planEvery,
  SAVE_ANNOTATIONS,
} from "../save.ts";
import { SignedAddresses, SIGNED_FOR_MINUTES } from "../signed-address.ts";
import { callAs, defineTool, noRecord, optional, ToolError, type ToolServices } from "../tool.ts";
import { Ids } from "../write.ts";

const DESCRIPTION = `Returns a link the User taps to put a file in Attic as a Document: a photo, a Receipt, a quote, a manual, or a warranty. A Receipt is any proof of what was paid, so an invoice or an order confirmation is a Receipt.

Save the records first. For one file or several with the same details, give \`title\`, \`kind\` and the other details once. For different details or destinations, give only \`files\`. Each entry needs a distinct \`label\` the User will recognize, plus its own title, kind and details. Give the User the one link. They pick the originals again and, for a list, match them to labels before confirming. Never assume the order or filenames identify the originals.

A shell client with the originals can POST one file at a time to the link: the bytes as the body, its type in \`content-type\` and SHA-256 in hex in \`x-content-sha256\`. For a list only, send the matching \`entry\` number from the reply in \`${ENTRY_HEADER}\`. Images and PDFs only, up to ${MOST_FILE_MEGABYTES} MB each.

The link works for ${SIGNED_FOR_MINUTES} minutes. Nothing is saved until a file arrives: the Document is made then, as one Change, and a Vendor that is not there yet is made with it. The same file sent twice is stored once, and its Document is attached to the records of both. What the second call says that the Document does not say yet, such as its \`text\`, is filled in, and nothing it says already is changed.

\`attach_to\` names each existing record by type and id. After log_visit, attach a plate photo to its Order and a menu page to every Order it shows, so it stays with that meal's wording and price. Use a Dish for a menu entry without an Order. Attach general photos and the optional Receipt to the Visit. Give the Receipt total if known. No tax or tip breakdown is needed. For dining alone, omit \`property\` and \`vendor\`: a Restaurant is not a Vendor.

A household Document is at the Property given, or at the one Current property. When there is not exactly one Current property, a Document attached to a record is at no Property, and one attached to nothing has to say which.

What comes back is the link, when it runs out, the Property, and what the Document will be attached to, by name.`;

const ATTACHED_TO = Schema.Struct({
  type: Schema.Literals(ATTACHABLE).annotate({ description: "What kind of record it is." }),
  id: Schema.String.annotate({ description: "The record's id, as search or get_record gives it." }),
});

const FIELDS = {
  title: nameText(
    'What the Document is, as the User would look for it, such as "Dishwasher order confirmation".',
  ),
  kind: Schema.Literals(KINDS).annotate({
    description:
      "What kind of Document it is. A Receipt is any proof of what was paid: a store receipt, an invoice, or an order confirmation.",
  }),
  date: optional(
    partialDate("The date on the Document itself, such as the day of the order, not today."),
  ),
  total: optional(amount("The total the Document shows.")),
  vendor: optional(
    nameText(
      "The Vendor the Document is from, by name, matched whatever its case. One that is not there yet is made when the file arrives.",
    ),
  ),
  text: optional(
    Schema.String.annotate({
      description:
        "What the file says, as you read it: the lines worth finding it by later, such as the store, the items, their part numbers, and the order number. search finds the Document by this.",
    }),
  ),
  attach_to: optional(
    Schema.Array(ATTACHED_TO)
      .annotate({
        description: `The records the Document is about, up to ${MOST_IN_ONE_CALL}: the Item a Receipt is for, the Work an invoice is for, the Vendor it is from. Leave it out for a Document that is about nothing in Attic yet.`,
      })
      .check(
        Schema.isMaxLength(MOST_IN_ONE_CALL, {
          message: `Expected at most ${MOST_IN_ONE_CALL} records to attach the Document to.`,
        }),
      ),
  ),
  property: optional(
    nameText(
      "The Property by id or name. Defaults to the Current property for household files. Omit for dining alone.",
    ),
  ),
};

const LIST = { field: "files", singular: "file", plural: "files" };
const Expected = Schema.Struct({
  label: nameText('How the User will recognize this original, such as "Fridge model sticker".'),
  ...FIELDS,
});
type Entry = Partial<typeof Expected.Type> & { readonly id?: never };

export const requestUploadLink = defineTool({
  name: "request_upload_link",
  description: DESCRIPTION,
  input: Schema.Struct({
    ...FIELDS,
    title: optional(FIELDS.title),
    kind: optional(FIELDS.kind),
    files: optional(
      listOf(Expected, LIST).annotate({
        description: `Up to ${MOST_IN_ONE_CALL} originals to match by label. Give no other fields beside this list. Each upload has its own Change.`,
      }),
    ),
  }),
  // It keeps the request until the link runs out, and writes no record.
  annotations: SAVE_ANNOTATIONS,
  run: ({ files, ...one }) =>
    Effect.gen(function* () {
      const entries = yield* entriesOf<Entry>(LIST, one, files);
      const targets = yield* attachmentsFor(entries.all);
      const propertyFor = propertyForOnce();
      const labels = new Set<string>();
      const plans = yield* planEvery(
        entries,
        Effect.fnUntraced(function* (file: Entry) {
          const { label, title, kind, total, attach_to, property: given } = file;
          if (title === undefined || kind === undefined) {
            return yield* new ToolError({
              message: "Give a title and kind, or a list in `files`.",
            });
          }
          if (label !== undefined) {
            const key = nameKey(label.replace(/\s+/g, " "));
            if (labels.has(key)) {
              return yield* new ToolError({
                message: `Give each file a different label. "${label}" is already in the list.`,
              });
            }
            labels.add(key);
          }
          const attached = targets(attach_to);
          const missing = attached.filter(({ name }) => name === null);
          if (missing.length > 0) {
            return yield* new ToolError({
              message: missing.map(({ type, id }) => noRecord(type, id).message).join(" "),
            });
          }

          const diningOnly =
            attached.length > 0 &&
            attached.every(({ type }) => type === "dish" || type === "order" || type === "visit");
          if (diningOnly && (given !== undefined || file.vendor !== undefined)) {
            return yield* new ToolError({
              message:
                "Leave out property and vendor for dining. The Visit identifies the Restaurant.",
            });
          }
          if (
            kind === "receipt" &&
            attached.some(({ type }) => type === "dish" || type === "order")
          ) {
            return yield* new ToolError({
              message: "Attach a meal Receipt to the Visit, not a Dish or Order.",
            });
          }
          const property = diningOnly
            ? null
            : yield* orAtNoProperty(propertyFor(given), given, attached.length > 0);

          const request = {
            title,
            kind,
            doc_date: file.date,
            total_cents: total === undefined ? undefined : inCents(total),
            vendor: file.vendor,
            text: file.text,
            attach_to: attached.map(({ type, id }) => ({ type, id })),
            property_id: property?.id ?? null,
          };
          return { request, destination: { property, attach_to: attached } };
        }),
      );

      const requestId = yield* (yield* Ids).next;
      const { address, until } = yield* (yield* SignedAddresses).sign(uploadPath(requestId));
      const link = { link: address, until: new Date(until).toISOString() };
      if (files === undefined) {
        const { request, destination } = plans[0]!;
        yield* keepUploadRequest(requestId, request, until);
        const next = `Give the User this link. They tap it and pick the file again, or several files. It works for ${SIGNED_FOR_MINUTES} minutes.`;
        return { ...link, next, ...destination };
      }
      yield* keepUploadRequest(
        requestId,
        {
          files: files.map(({ label }, at) => ({ label, ...plans[at]!.request })),
        },
        until,
      );
      return {
        ...link,
        next: `Give the User this link to match originals to labels and confirm within ${SIGNED_FOR_MINUTES} minutes. For a shell upload, send each file's entry number in ${ENTRY_HEADER}.`,
        files: files.map(({ label }, entry) => ({ entry, label, ...plans[entry]!.destination })),
      };
    }),
});

/** How a file that arrived ended: the Document it is, or why nothing was stored. */
export type Arrival =
  | { readonly ok: true; readonly document_id: string; readonly change_id: string | null }
  | { readonly ok: false; readonly refused: string };

/**
 * Makes a Document of a file that arrived on a link this tool made, and says how it ended. The
 * Change is under this tool's name, since it finishes the call that asked for the link. A
 * refusal is the message the sender is shown. Anything nobody planned for is logged, and the
 * sender is told only that there was a failure, as a client is by `callTool`.
 */
export const receiveFile = (
  requestId: string,
  file: ArrivedFile,
  store: (key: string) => Effect.Effect<void, ToolError>,
  services: Layer.Layer<ToolServices, unknown>,
): Effect.Effect<Arrival> =>
  Effect.map(
    callAs(requestUploadLink.name, documentFrom(requestId, file, store), services),
    ({ text, isError }): Arrival =>
      isError ? { ok: false, refused: text } : { ok: true, ...JSON.parse(text) },
  );
