import { Effect, Schema } from "effect";
import { partialDate } from "../dates.ts";
import { isObject } from "../output.ts";
import {
  definedColumns,
  MOST_IN_ONE_CALL,
  nameText,
  refuseGivenAndCleared,
  valueOrCleared,
} from "../save.ts";
import { defineSave } from "../save-tool.ts";
import { optional, ToolError } from "../tool.ts";
import { planVehicleFacts } from "../vehicle-facts.ts";
import { vehicleSlug, vehicleWith } from "../vehicle.ts";
import { vehicleWork, WORK_FIELDS } from "./log-work.ts";

const DESCRIPTION = `Logs completed service or paperwork for one vehicle as one piece of Work at no Property. Give the vehicle's Item id, kind and title. Record the Vendor and Cost once for the whole visit, even for several services. Use log_work for shared expenses or general Work.

To correct this vehicle's off-site Work, give its Work id too. Without an id, even a second call for the same date adds another visit. Omit a field or send null to keep it. Use clear to empty a field. Setting or clearing odometer_miles also replaces or removes any older odometer field on that Work.

Give installed_part only for an installation, and registration_expires for a renewal. The Work date determines which facts become current on the Item in the same Change. If the dates or source cannot settle it, ask the User and retry with resolve_current for the listed facts. Never fill in historical Work from today's Parts.

Returns the Change id, the records saved, facts.current and facts.historical for installations and renewals, and the Work as get_record shows it.`;

const Service = Schema.Struct({
  slug: vehicleSlug.annotate({
    description:
      "Reuse the same lowercase kebab-case slug for the same service across visits. Examples: oil-change, tire-rotation, front-brake-inspection.",
  }),
  description: optional(
    Schema.String.annotate({ description: "Verbatim wording of this service." }),
  ),
  installed_part: optional(
    Schema.Struct({
      slug: vehicleSlug.annotate({ description: "Part key on the Item, e.g. tires or battery." }),
      name: nameText("Name of the Part installed."),
      brand: optional(Schema.String),
      model: optional(Schema.String),
      size: optional(Schema.String.annotate({ description: "Use this for a tire size." })),
      part_number: optional(Schema.String),
      data: optional(
        Schema.Record(Schema.String, Schema.Unknown).annotate({
          description:
            "Other reported details of this Part. Money is integer cents under a key ending in _cents.",
        }),
      ),
    }).annotate({
      description:
        "The whole Part as installed on this visit. Replaces all previous fields when current.",
    }),
  ),
});

const Services = Schema.Array(Service)
  .annotate({
    description: `Up to ${MOST_IN_ONE_CALL} services performed, in order, each slug once. Replaces the whole list. Give [] to empty it.`,
  })
  .check(
    Schema.isMaxLength(MOST_IN_ONE_CALL),
    Schema.makeFilter((entries) => {
      const services = new Map<string, number>();
      const parts = new Map<string, number>();
      return entries.flatMap(({ slug, installed_part }, at) => {
        const duplicate = (seen: Map<string, number>, key: string, field: string[]) => {
          const earlier = seen.get(key);
          if (earlier === undefined) {
            seen.set(key, at);
            return [];
          }
          return [
            {
              path: [at, ...field],
              issue: `"${key}" is already in services.${earlier}. Give each service and each Part once.`,
            },
          ];
        };
        return [
          ...duplicate(services, slug, ["slug"]),
          ...(installed_part
            ? duplicate(parts, installed_part.slug, ["installed_part", "slug"])
            : []),
        ];
      });
    }),
  );

export const logVehicleService = defineSave({
  name: "log_vehicle_service",
  description: DESCRIPTION,
  input: Schema.Struct({
    vehicle: Schema.String.annotate({
      description: "Item id of an existing Belonging, from search.",
    }),
    ...WORK_FIELDS,
    purpose: optional(
      Schema.Literals(["service", "paperwork"]).annotate({
        description:
          "Defaults to service for new visits. Use paperwork for registration or title fees. Give the purpose when first adopting older Work of kind other or improvement.",
      }),
    ),
    services: optional(Services),
    registration_expires: optional(
      partialDate("Expiration granted by this paperwork, not the renewal date."),
    ),
    resolve_current: optional(
      Schema.Array(Schema.Struct({ fact: Schema.String, use_new: Schema.Boolean }))
        .annotate({
          description:
            'Only for ambiguous facts, e.g. [{"fact":"part:tires","use_new":false}]. True makes this visit the source, false saves history only.',
        })
        .check(Schema.isMaxLength(MOST_IN_ONE_CALL)),
    ),
    odometer_miles: optional(
      Schema.Finite.annotate({
        description:
          "Miles recorded at this visit, only with a date. Never infer mileage from the Item or routinely ask for it.",
      }).check(Schema.isGreaterThanOrEqualTo(0)),
    ),
    clear: optional(
      Schema.Array(
        Schema.Literals([
          "date",
          "description",
          "vendor",
          "cost",
          "odometer_miles",
          "registration_expires",
        ]),
      ).annotate({
        description: "Fields to empty. When clearing the date, clear any odometer_miles too.",
      }),
    ),
  }),
  plan: (entry) =>
    Effect.gen(function* () {
      const {
        vehicle,
        purpose,
        services,
        odometer_miles,
        registration_expires,
        resolve_current,
        clear = [],
        ...work
      } = entry;
      const item = yield* vehicleWith(vehicle);
      const { was, plan } = yield* vehicleWork(vehicle, work.id);
      yield* refuseGivenAndCleared(entry, clear);

      const miles = valueOrCleared(clear)("odometer_miles", odometer_miles);
      const previous = was?.data;
      const date = clear.includes("date") ? null : (work.date ?? was?.date ?? null);
      const reading =
        miles === undefined ? (previous?.odometer_miles ?? previous?.odometer) : miles;
      if (!date && reading != null) {
        return yield* new ToolError({
          message:
            "Mileage needs a date. Give a date, omit a new reading or name odometer_miles in clear to remove the existing reading.",
        });
      }

      // An old inspection, repair or maintenance entry already identifies service.
      // A correction to a fee alone does not tell us whether it was paperwork.
      const first = previous?.vehicle_service === undefined;
      const kind = work.kind ?? was?.kind;
      if (first && was && !purpose && (kind === "other" || kind === "improvement")) {
        return yield* new ToolError({
          message: `Give purpose as service or paperwork for Work ${work.id}, or use log_work to leave it unclassified.`,
        });
      }
      const prior = isObject(previous?.vehicle_service) ? previous.vehicle_service : {};
      const recap = definedColumns({
        purpose: purpose ?? (first ? "service" : undefined),
        services: services ?? (first ? [] : undefined),
        registration_expires: valueOrCleared(clear)("registration_expires", registration_expires),
      });
      const after = { ...prior, ...recap };
      if (after.registration_expires != null && after.purpose !== "paperwork") {
        return yield* new ToolError({
          message:
            "Use purpose paperwork for Work with registration_expires. Correct the renewal or undo its Change.",
        });
      }
      const { id, steps } = yield* plan({
        ...work,
        clear: clear.filter(
          (field) => field !== "odometer_miles" && field !== "registration_expires",
        ),
        data: {
          vehicle_service: recap,
          odometer_miles: miles,
          ...(miles !== undefined && { odometer: null, odometer_unit: null }),
        },
      });
      const changes = yield* planVehicleFacts(
        item,
        id,
        was,
        { date, recap: after },
        resolve_current,
      );
      return {
        steps: [...steps, ...changes.steps],
        facts: changes.facts,
        show: { type: "work", id },
      };
    }),
});
