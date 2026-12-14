-- Synthetic rows from the schema through 0012. The four keyed saves and the
-- Order correction came from the pre-rename tools, including hashes and snapshots.
INSERT INTO properties (id, name, tenure, address, start_on, end_on, data, created_at, updated_at) VALUES
  ('home', 'House', 'own', NULL, NULL, NULL, '{}', '2026-12-14T12:53:23.359Z', '2026-12-14T12:53:23.359Z');
INSERT INTO spaces (id, property_id, name, data) VALUES
  ('space', 'home', 'Kitchen', '{}');
INSERT INTO vendors (id, name, role, data, created_at, updated_at) VALUES
  ('vendor', 'Bright', NULL, '{}', '2026-12-14T12:53:23.360Z', '2026-12-14T12:53:23.360Z');
INSERT INTO projects (id, property_id, title, status, start_on, end_on, data, created_at, updated_at) VALUES
  ('id-0001', 'home', 'Lighting', 'open', NULL, NULL, '{}', '2026-12-14T12:53:23.386Z', '2026-12-14T12:53:23.386Z');
INSERT INTO project_spaces (project_id, space_id) VALUES
  ('id-0001', 'space');
INSERT INTO quotes (id, project_id, vendor_id, amount_cents, quoted_on, data, created_at, updated_at) VALUES
  ('id-0003', 'id-0001', 'vendor', 12500, NULL, '{}', '2026-12-14T12:53:23.395Z', '2026-12-14T12:53:23.395Z');
INSERT INTO categories (id, name, parent_id, data) VALUES
  ('cycles', 'Cycles', NULL, '{}');
INSERT INTO items (id, property_id, space_id, scope, category_id, name, acquired_on, price_cents, vendor_id, status, status_on, proceeds_cents, data, created_at, updated_at) VALUES
  ('bike', NULL, NULL, 'belonging', 'cycles', 'Bike', NULL, NULL, NULL, 'active', NULL, NULL, '{}', '2026-12-14T12:53:23.399Z', '2026-12-14T12:53:23.399Z');
INSERT INTO schedules (id, property_id, item_id, title, interval_days, last_done_on, next_due_on, active, data) VALUES
  ('check', 'home', NULL, 'Check lights', 30, NULL, '2026-12-20', 1, '{}');
INSERT INTO work (id, property_id, project_id, kind, title, description, date, cost_cents, diy, vendor_id, schedule_id, data, created_at, updated_at) VALUES
  ('w', 'home', 'id-0001', 'maintenance', 'Checked lights', NULL, NULL, NULL, 0, NULL, 'check', '{}', '2026-12-14T12:53:23.399Z', '2026-12-14T12:53:23.399Z'),
  ('away', NULL, NULL, 'repair', 'Fixed wheel', NULL, NULL, NULL, 0, NULL, NULL, '{}', '2026-12-14T12:53:23.399Z', '2026-12-14T12:53:23.399Z');
INSERT INTO work_items (work_id, item_id) VALUES
  ('away', 'bike');
INSERT INTO family_members (id, name, aliases, is_user, data, created_at, updated_at) VALUES
  ('id1', 'Ada', '[]', NULL, '{}', '2026-12-14T12:53:23.400Z', '2026-12-14T12:53:23.400Z'),
  ('id2', 'Ben', '[]', NULL, '{}', '2026-12-14T12:53:23.400Z', '2026-12-14T12:53:23.400Z'),
  ('id3', 'Cam', '[]', NULL, '{}', '2026-12-14T12:53:23.400Z', '2026-12-14T12:53:23.400Z');
INSERT INTO restaurants (id, name, address, data, created_at, updated_at) VALUES
  ('cafe', 'Cafe', 'Main', '{}', '2026-12-14T12:53:23.400Z', '2026-12-14T12:53:23.400Z');
INSERT INTO dishes (id, restaurant_id, name, description, data, created_at, updated_at) VALUES
  ('id-0007', 'cafe', 'Soup', NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z'),
  ('id-0012', 'cafe', 'Tea', NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z');
INSERT INTO visits (id, restaurant_id, date, kind, notes, data, created_at, updated_at) VALUES
  ('id-0006', 'cafe', '2026-11-10', NULL, NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.413Z');
INSERT INTO visit_attendees (visit_id, family_member_id) VALUES
  ('id-0006', 'id1'),
  ('id-0006', 'id2'),
  ('id-0006', 'id3');
INSERT INTO orders (id, visit_id, dish_id, name, description, modifications, data, created_at, updated_at) VALUES
  ('id-0008', 'id-0006', 'id-0007', 'Soup', 'With crackers', NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.413Z'),
  ('id-0013', 'id-0006', 'id-0012', 'Tea', NULL, NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z');
INSERT INTO order_members (order_id, family_member_id) VALUES
  ('id-0008', 'id1'),
  ('id-0008', 'id2');
INSERT INTO order_tasters (order_id, family_member_id) VALUES
  ('id-0008', 'id3');
INSERT INTO reviews (id, family_member_id, order_id, visit_id, rating, observations, repeat, data, created_at, updated_at) VALUES
  ('id-0009', 'id1', 'id-0008', NULL, 4.5, NULL, NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z'),
  ('id-0010', 'id2', 'id-0008', NULL, 4.0, NULL, NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z'),
  ('id-0011', 'id3', 'id-0008', NULL, 2.0, NULL, NULL, '{}', '2026-12-14T12:53:23.407Z', '2026-12-14T12:53:23.407Z');
INSERT INTO documents (id, property_id, status, kind, title, doc_date, total_cents, vendor_id, source, r2_key, mime_type, size_bytes, sha256, text, data, received_at, updated_at) VALUES
  ('menu', NULL, 'filed', 'photo', 'Soup menu', NULL, NULL, NULL, NULL, 'menu', 'application/pdf', 9, '139f8e3c49eee3b6005b9850695aef3d67fab80676e6e69714caf66667fa38ae', 'Soup menu', '{}', '2026-12-14T12:53:23.415Z', '2026-12-14T12:53:23.415Z');
INSERT INTO document_links (document_id, entity_type, entity_id) VALUES
  ('menu', 'order', 'id-0008');
INSERT INTO changes (id, tool, undoes, created_at, idempotency_key, request_hash, save_result) VALUES
  ('id-0002', 'save_project', NULL, '2026-12-14T12:53:23.386Z', 'lights', 'JuB4/RVI6x/wXzgQ6p5E5FR+uhCcYQQZpcmpfDtUv5g=', '{"created":[{"type":"project","id":"id-0001","name":"Lighting"}],"updated":[],"project_id":"id-0001"}'),
  ('id-0004', 'save_quote', NULL, '2026-12-14T12:53:23.394Z', 'quote', 'oZ5XF4zb6M/LWXEpocOX3VwmORZpY5tdYd5YnaqHETM=', '{"created":[{"type":"quote","id":"id-0003","name":"Bright for Lighting"}],"updated":[],"project_id":"id-0001"}'),
  ('id-0005', 'save_category', NULL, '2026-12-14T12:53:23.398Z', 'cycles', '3C1b4fde15WogGjbMg/BmlHY/SbL38Tcc5VMjpeUMro=', '{"created":[{"type":"category","id":"cycles","name":"Cycles"}],"updated":[],"category_id":"cycles"}'),
  ('id-0014', 'log_visit', NULL, '2026-12-14T12:53:23.406Z', 'lunch', 'cH3zdgBoWiKyjd93YB6o3teL9HibQJhCBUc/y20gBFw=', '{"created":[{"type":"visit","id":"id-0006","name":"2026-11-10"},{"type":"dish","id":"id-0007","name":"Soup"},{"type":"order","id":"id-0008","name":"Soup"},{"type":"review","id":"id-0009","name":"Ada"},{"type":"review","id":"id-0010","name":"Ben"},{"type":"review","id":"id-0011","name":"Cam"},{"type":"dish","id":"id-0012","name":"Tea"},{"type":"order","id":"id-0013","name":"Tea"}],"updated":[],"orders":[{"id":"id-0008","dish_id":"id-0007"},{"id":"id-0013","dish_id":"id-0012"}],"visit_id":"id-0006"}'),
  ('id-0015', 'log_visit', NULL, '2026-12-14T12:53:23.413Z', NULL, NULL, NULL);
INSERT INTO change_records (change_id, entity_type, entity_id, before, after) VALUES
  ('id-0002', 'project', 'id-0001', NULL, '{"id":"id-0001","property_id":"home","title":"Lighting","status":"open","start_on":null,"end_on":null,"data":{},"created_at":"2026-12-14T12:53:23.386Z","updated_at":"2026-12-14T12:53:23.386Z","spaces":["space"]}'),
  ('id-0004', 'quote', 'id-0003', NULL, '{"id":"id-0003","project_id":"id-0001","vendor_id":"vendor","amount_cents":12500,"quoted_on":null,"data":{},"created_at":"2026-12-14T12:53:23.395Z","updated_at":"2026-12-14T12:53:23.395Z"}'),
  ('id-0005', 'category', 'cycles', NULL, '{"id":"cycles","name":"Cycles","parent_id":null,"data":{}}'),
  ('id-0014', 'visit', 'id-0006', NULL, '{"id":"id-0006","restaurant_id":"cafe","date":"2026-11-10","kind":null,"notes":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z","attendees":["id1","id2","id3"]}'),
  ('id-0014', 'dish', 'id-0007', NULL, '{"id":"id-0007","restaurant_id":"cafe","name":"Soup","description":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z"}'),
  ('id-0014', 'dish', 'id-0012', NULL, '{"id":"id-0012","restaurant_id":"cafe","name":"Tea","description":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z"}'),
  ('id-0014', 'order', 'id-0008', NULL, '{"id":"id-0008","visit_id":"id-0006","dish_id":"id-0007","name":"Soup","description":"With toast","modifications":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z","ordered_by":["id1"],"tasted_by":["id2","id3"]}'),
  ('id-0014', 'order', 'id-0013', NULL, '{"id":"id-0013","visit_id":"id-0006","dish_id":"id-0012","name":"Tea","description":null,"modifications":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z","ordered_by":[],"tasted_by":[]}'),
  ('id-0014', 'review', 'id-0009', NULL, '{"id":"id-0009","family_member_id":"id1","order_id":"id-0008","visit_id":null,"rating":4.5,"observations":null,"repeat":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z"}'),
  ('id-0014', 'review', 'id-0010', NULL, '{"id":"id-0010","family_member_id":"id2","order_id":"id-0008","visit_id":null,"rating":4.0,"observations":null,"repeat":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z"}'),
  ('id-0014', 'review', 'id-0011', NULL, '{"id":"id-0011","family_member_id":"id3","order_id":"id-0008","visit_id":null,"rating":2.0,"observations":null,"repeat":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z"}'),
  ('id-0015', 'visit', 'id-0006', '{"id":"id-0006","restaurant_id":"cafe","date":"2026-11-10","kind":null,"notes":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z","attendees":["id1","id2","id3"]}', '{"id":"id-0006","restaurant_id":"cafe","date":"2026-11-10","kind":null,"notes":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.413Z","attendees":["id1","id2","id3"]}'),
  ('id-0015', 'order', 'id-0008', '{"id":"id-0008","visit_id":"id-0006","dish_id":"id-0007","name":"Soup","description":"With toast","modifications":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.407Z","ordered_by":["id1"],"tasted_by":["id2","id3"]}', '{"id":"id-0008","visit_id":"id-0006","dish_id":"id-0007","name":"Soup","description":"With crackers","modifications":null,"data":{},"created_at":"2026-12-14T12:53:23.407Z","updated_at":"2026-12-14T12:53:23.413Z","ordered_by":["id1","id2"],"tasted_by":["id3"]}');
