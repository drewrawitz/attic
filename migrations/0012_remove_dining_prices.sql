-- Keep the wording at the meal and on the menu. Earlier Changes retain their snapshots.
ALTER TABLE orders DROP COLUMN price_cents;
ALTER TABLE dishes DROP COLUMN price_cents;
