-- Keep only the location and descriptive details on a Restaurant.
ALTER TABLE restaurants DROP COLUMN wishlist;
ALTER TABLE restaurants DROP COLUMN reason;
ALTER TABLE restaurants DROP COLUMN closed;
