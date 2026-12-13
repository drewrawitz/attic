-- One person's opinion of one serving or of the whole meal. A missing rating or
-- repeat preference means they did not say, even if the other is known.
CREATE TABLE reviews (
  id                TEXT PRIMARY KEY,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  order_id          TEXT REFERENCES orders(id),
  visit_id          TEXT REFERENCES visits(id),
  rating            REAL CHECK (rating BETWEEN 1 AND 5 AND rating = round(rating, 1)),
  observations      TEXT,
  repeat            TEXT CHECK (repeat IN ('yes', 'no', 'maybe')),
  data              TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((order_id IS NULL) <> (visit_id IS NULL)),
  CHECK (rating IS NOT NULL OR length(trim(coalesce(observations, ''))) > 0 OR repeat IS NOT NULL),
  UNIQUE (order_id, family_member_id),
  UNIQUE (visit_id, family_member_id)
);
CREATE INDEX reviews_by_member ON reviews (family_member_id);
