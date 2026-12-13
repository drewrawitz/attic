CREATE TABLE dishes (
  id             TEXT PRIMARY KEY,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  name           TEXT NOT NULL COLLATE NOCASE,  -- menu name at this branch
  description    TEXT,                          -- verbatim menu wording
  price_cents    INTEGER CHECK (price_cents >= 0),  -- menu price, NULL if unknown
  data           TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (restaurant_id, name)
);

CREATE TABLE dish_interests (
  id                TEXT PRIMARY KEY,
  dish_id           TEXT NOT NULL REFERENCES dishes(id),
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  requested_on      TEXT NOT NULL,  -- when this Family member expressed interest, not a meal date
  reason            TEXT,
  active            INTEGER DEFAULT 1 CHECK (active = 1),  -- NULL once withdrawn, keeping the original request
  data              TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (requested_on GLOB '[0-9][0-9][0-9][0-9]'
      OR requested_on GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]'
      OR requested_on GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  UNIQUE (dish_id, family_member_id, active)
);
CREATE INDEX dish_interests_by_member ON dish_interests (family_member_id);
