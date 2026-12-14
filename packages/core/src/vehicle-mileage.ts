// Bind ?1 to the vehicle's Item id. As in get_record, one piece of Work can
// name the Item both directly and through its Schedule.
export const ON_VEHICLE = `(work.id IN (SELECT work_id FROM work_items WHERE item_id = ?1)
                     OR work.schedule_id IN (SELECT id FROM maintenance_schedules WHERE item_id = ?1))`;

// Check the JSON type too: SQLite extracts true and false as 1 and 0.
const invalid = (key: string) => `json_type(data, '$.${key}') IS NOT NULL AND (
  json_type(data, '$.${key}') NOT IN ('integer', 'real') OR
  (data ->> '$.${key}') NOT BETWEEN 0 AND ${Number.MAX_VALUE})`;

// One row per piece of Work, independent of other visits. Only a dated reading
// attributable to this Item alone can anchor a distance or a recommendation.
export const VEHICLE_MILEAGE = `
  WITH visits AS (
    SELECT work.id, work.date, work.data,
           (EXISTS (SELECT 1 FROM work_items WHERE work_id = work.id AND item_id <> ?1)
            OR EXISTS (SELECT 1 FROM maintenance_schedules WHERE id = work.schedule_id AND item_id <> ?1)) AS shared,
           work.data ->> '$.odometer_miles' AS recorded,
           work.data ->> '$.odometer' AS legacy,
           lower(trim(work.data ->> '$.odometer_unit')) AS unit
      FROM work WHERE ${ON_VEHICLE}
  ), checked AS (
    SELECT *, CASE
      WHEN json_type(data, '$.odometer_miles') IS NULL AND json_type(data, '$.odometer') IS NULL THEN NULL
      WHEN shared THEN 'Shared Work: mileage cannot be assigned to one Item.'
      WHEN date IS NULL THEN 'Undated Work: mileage needs a date.'
      WHEN ${invalid("odometer_miles")} OR ${invalid("odometer")} THEN 'Invalid mileage: expected a finite nonnegative number.'
      WHEN (legacy IS NOT NULL OR unit IS NOT NULL) AND coalesce(unit, '') NOT IN ('mi', 'miles')
        THEN 'Unknown or conflicting odometer unit: expected mi or miles.'
      WHEN recorded <> legacy THEN 'Conflicting odometer_miles and odometer readings.'
    END AS issue FROM visits
  )
  SELECT id, date, shared, CASE WHEN issue IS NULL THEN coalesce(recorded, legacy) END AS miles, issue
    FROM checked`;
