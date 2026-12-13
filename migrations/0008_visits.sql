-- Only a recorded meal counts as a Visit. Two meals can have the same date and branch.
CREATE TABLE visits (
  id             TEXT PRIMARY KEY,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  date           TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]'
                    OR date GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]'
                    OR date GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  kind           TEXT CHECK (kind IN ('dine_in', 'takeout')),
  notes          TEXT,  -- plain text, including who wanted to try what next time and why
  data           TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX visits_by_restaurant ON visits (restaurant_id, date);

-- One serving, even when shared. Menu fields describe this meal, not today's Dish.
CREATE TABLE orders (
  id             TEXT PRIMARY KEY,
  visit_id       TEXT NOT NULL REFERENCES visits(id),
  dish_id        TEXT NOT NULL REFERENCES dishes(id),
  name           TEXT,  -- NULL if the name at the time is unknown
  description    TEXT,  -- verbatim
  price_cents    INTEGER CHECK (price_cents >= 0),
  modifications  TEXT,
  data           TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX orders_by_visit ON orders (visit_id);
CREATE INDEX orders_by_dish ON orders (dish_id);

-- Attendance, ordering (including sharing), and tasting alone are independent facts.
CREATE TABLE visit_attendees (
  visit_id          TEXT NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  PRIMARY KEY (visit_id, family_member_id)
);
CREATE INDEX visit_attendees_member ON visit_attendees (family_member_id);

CREATE TABLE order_members (
  order_id          TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  PRIMARY KEY (order_id, family_member_id)
);
CREATE INDEX order_members_member ON order_members (family_member_id);

CREATE TABLE order_tasters (
  order_id          TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  PRIMARY KEY (order_id, family_member_id)
);
CREATE INDEX order_tasters_member ON order_tasters (family_member_id);
