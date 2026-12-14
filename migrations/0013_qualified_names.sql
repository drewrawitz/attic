-- Rename in place so SQLite updates the foreign keys and work_log. The record
-- types and link names in Change snapshots are independent of table names.
ALTER TABLE projects RENAME TO property_projects;
ALTER TABLE project_spaces RENAME TO property_project_spaces;
ALTER TABLE quotes RENAME TO project_quotes;
ALTER TABLE schedules RENAME TO maintenance_schedules;

ALTER TABLE visits RENAME TO dining_visits;
ALTER TABLE visit_attendees RENAME TO dining_visit_attendees;
ALTER TABLE orders RENAME TO dining_orders;
ALTER TABLE order_members RENAME TO dining_order_members;
ALTER TABLE order_tasters RENAME TO dining_order_tasters;
ALTER TABLE reviews RENAME TO dining_reviews;
