-- One Restaurant per location. Looking it up, saving it, and putting it on the
-- wishlist say nothing about whether the User has eaten there.
CREATE TABLE restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE,
  address     TEXT NOT NULL COLLATE NOCASE,   -- street address of this branch
  wishlist    INTEGER NOT NULL DEFAULT 0 CHECK (wishlist IN (0, 1)),
  reason      TEXT,                           -- why try it, or who recommended it
  closed      INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  data        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (name, address)
);
