-- A Person has one identity across domains. Keep the original ids and the
-- name of the tool that made each Change, including on deleted records.
ALTER TABLE diners RENAME TO people;

-- Move the same three keys in live rows and both snapshots so an undo
-- cannot bring back the old shape. Leave unrelated data alone.
CREATE TABLE person_preferences (original TEXT PRIMARY KEY, migrated TEXT NOT NULL);

INSERT INTO person_preferences (original, migrated)
WITH versions(data) AS (
  SELECT json(data) FROM people
  UNION SELECT before -> '$.data' FROM change_records WHERE entity_type = 'diner'
  UNION SELECT after  -> '$.data' FROM change_records WHERE entity_type = 'diner'
)
SELECT data, json_patch(
  json_remove(data, '$.likes', '$.dislikes', '$.preparation'),
  json_object('dining', json_patch('{}', json_object(
    'likes', data -> '$.likes',
    'dislikes', data -> '$.dislikes',
    'preparation', data -> '$.preparation'
  )))
)
FROM versions
WHERE data -> '$.likes' IS NOT NULL OR data -> '$.dislikes' IS NOT NULL
   OR data -> '$.preparation' IS NOT NULL;

UPDATE people SET data = migrated FROM person_preferences WHERE json(data) = original;

UPDATE change_records SET
  entity_type = 'person',
  before = coalesce((SELECT json_set(before, '$.data', json(migrated))
                       FROM person_preferences WHERE original = before -> '$.data'), before),
  after = coalesce((SELECT json_set(after, '$.data', json(migrated))
                      FROM person_preferences WHERE original = after -> '$.data'), after)
WHERE entity_type = 'diner';

DROP TABLE person_preferences;
