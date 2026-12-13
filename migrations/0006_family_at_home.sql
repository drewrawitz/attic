-- Only explicit assignments. Using a Space says nothing about owning Items in it.
CREATE TABLE item_owners (
  item_id           TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  PRIMARY KEY (item_id, family_member_id)
);
CREATE INDEX item_owners_member ON item_owners (family_member_id);

CREATE TABLE space_family_members (
  space_id          TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  family_member_id  TEXT NOT NULL REFERENCES family_members(id),
  PRIMARY KEY (space_id, family_member_id)
);
CREATE INDEX space_family_members_member ON space_family_members (family_member_id);
