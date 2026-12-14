import { Effect, Schema } from "effect";
import { MOST_IN_ONE_CALL, refuseGivenAndCleared, valueOrCleared } from "../save.ts";
import { defineSave } from "../save-tool.ts";
import { optional, ToolError } from "../tool.ts";
import { vehicleWith } from "../vehicle.ts";
import { vehicleWork, WORK_FIELDS } from "./log-work.ts";

const DESCRIPTION = `Logs completed service or paperwork for one vehicle as one piece of Work at no Property. Give the vehicle's Item id, kind and title. Record the Vendor and Cost once for the whole visit, even for several services. Use log_work for shared expenses or general Work.

To correct this vehicle's off-site Work, give its Work id too. Without an id, even a second call for the same date adds another visit. Omit a field or send null to keep it. Use clear to empty a field. Setting or clearing odometer_miles also replaces or removes any older odometer field on that Work.

Returns the Change id, the records saved (including any new Vendor or Note), and the Work as get_record shows it. The Item stays unchanged.`;

const Service = Schema.Struct({
  slug: Schema.String.annotate({
    description:
      "Reuse the same lowercase kebab-case slug for the same service across visits. Examples: oil-change, tire-rotation, front-brake-inspection.",
  }).check(
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
      message: "Expected a lowercase kebab-case slug, such as oil-change.",
    }),
  ),
  description: optional(
    Schema.String.annotate({ description: "Verbatim wording of this service." }),
  ),
});

const Services = Schema.Array(Service)
  .annotate({
    description: `Up to ${MOST_IN_ONE_CALL} services performed, in order, each slug once. Replaces the whole list. Give [] to empty it.`,
  })
  .check(
    Schema.isMaxLength(MOST_IN_ONE_CALL),
    Schema.makeFilter((entries) => {
      const first = new Map<string, number>();
      return entries.flatMap(({ slug }, at) => {
        const earlier = first.get(slug);
        if (earlier !== undefined) {
          return [
            {
              path: [at, "slug"],
              issue: `"${slug}" is already in services.${earlier}. Give each service once.`,
            },
          ];
        }
        first.set(slug, at);
        return [];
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
    odometer_miles: optional(
      Schema.Finite.annotate({
        description:
          "Miles recorded at this visit, only with a date. Never infer mileage from the Item or routinely ask for it.",
      }).check(Schema.isGreaterThanOrEqualTo(0)),
    ),
    clear: optional(
      Schema.Array(
        Schema.Literals(["date", "description", "vendor", "cost", "odometer_miles"]),
      ).annotate({
        description: "Fields to empty. When clearing the date, clear any odometer_miles too.",
      }),
    ),
  }),
  plan: (entry) =>
    Effect.gen(function* () {
      const { vehicle, purpose, services, odometer_miles, clear = [], ...work } = entry;
      yield* vehicleWith(vehicle);
      const { was, plan } = yield* vehicleWork(vehicle, work.id);
      yield* refuseGivenAndCleared(entry, clear);

      const miles = valueOrCleared(clear)("odometer_miles", odometer_miles);
      const previous = was?.data;
      const date = clear.includes("date") ? null : (work.date ?? was?.date);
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
      const { id, steps } = yield* plan({
        ...work,
        clear: clear.filter((field) => field !== "odometer_miles"),
        data: {
          vehicle_service: first
            ? { purpose: purpose ?? "service", services: services ?? [] }
            : { purpose, services },
          odometer_miles: miles,
          ...(miles !== undefined && { odometer: null, odometer_unit: null }),
        },
      });
      return { steps, show: { type: "work", id } };
    }),
});
