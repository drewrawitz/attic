-- The Work that established each current fact. The value stays on the Item.
-- Existing values have no source until a save identifies one.
CREATE TABLE vehicle_fact_sources (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES items(id),
  work_id     TEXT NOT NULL REFERENCES work(id),
  fact        TEXT NOT NULL CHECK (
    fact = 'registration_expires' OR
    (fact GLOB 'part:[a-z0-9]*' AND substr(fact, 6) NOT GLOB '*[^a-z0-9-]*'
     AND fact NOT GLOB '*--*' AND fact NOT GLOB '*-')
  ),
  data        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (item_id, fact)
);
CREATE INDEX vehicle_fact_sources_by_work ON vehicle_fact_sources (work_id);
